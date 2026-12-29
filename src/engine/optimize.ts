/// Making a file smaller, and saying what in a file takes up its room.
///
/// Everything here works on a copy of the document made for the purpose: the
/// open document is not touched, and the result is the bytes of a new file.
import type * as MuPDF from "mupdf";
import type { OptimizeOptions, SpaceUsed } from "./convert-types";
import type { HiddenKind } from "./protect-types";
import { encodeJbig2 } from "./jbig2";
import * as sanitize from "./sanitize";
import { grayOf, scanKind } from "./scan-kind";
import { APP, readContent, tokens } from "./stamping";
import { deflateRaw } from "./zip";

let mupdf: typeof MuPDF;
export function useMupdf(module: typeof MuPDF): void {
  mupdf = module;
}

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;

const nameOf = (value: Obj) => (value.isName() ? value.asName() : "");
const numberOf = (value: Obj, otherwise = 0) => (value.isNumber() ? value.asNumber() : otherwise);

/** Every object of the document that is there, by number. */
// Nowhere here is a reference followed with resolve(): what it leads to is read
// through the reference itself. MuPDF 1.28 writes a picture without its data
// when the picture has been resolved and the file is then saved with its
// objects numbered anew (garbage=2 and up); test/optimize.test.ts holds it to that.
function* objects(doc: Doc): Generator<[number, Obj]> {
  const count = doc.countObjects();
  for (let num = 1; num < count; num++) {
    const object = doc.newIndirect(num);
    if (!object.isNull()) yield [num, object];
  }
}

// ---- What takes up the room --------------------------------------------------

type Kind = Exclude<keyof SpaceUsed, "total" | "overhead">;

/** What each kind of content takes up in a file of `total` bytes. */
export function spaceUsed(doc: Doc, total: number): SpaceUsed {
  const kinds = new Map<number, Kind>();
  const all = new Map<number, Obj>();
  for (const [num, object] of objects(doc)) all.set(num, object);

  const isPage = (object: Obj) => ["Page", "Pages", "Catalog"].includes(nameOf(object.get("Type")));
  /** Give `kind` to an object and all it leads to, stopping at pages and at what already has a kind. */
  const claim = (value: Obj, kind: Kind) => {
    const todo = [value];
    while (todo.length) {
      const next = todo.pop()!;
      if (next.isIndirect()) {
        const num = next.asIndirect();
        if (kinds.has(num) || !all.has(num) || isPage(next)) continue;
        kinds.set(num, kind);
      }
      if (next.isDictionary() || next.isArray()) next.forEach((child: Obj) => void ((child.isIndirect() || child.isDictionary() || child.isArray()) && todo.push(child)));
    }
  };

  // What an object is in itself comes first: a font used by a form field is still a font.
  for (const [num, object] of all) {
    const [type, subtype] = [nameOf(object.get("Type")), nameOf(object.get("Subtype"))];
    if (object.isStream() && subtype === "Image") kinds.set(num, "images");
    else if (type === "Metadata" && object.isStream()) kinds.set(num, "metadata");
    else if (type === "EmbeddedFile" && object.isStream()) kinds.set(num, "attachments");
  }
  for (const object of all.values()) {
    const type = nameOf(object.get("Type"));
    if (type === "Font" || type === "FontDescriptor") claim(object, "fonts");
    else if (type === "Filespec") claim(object, "attachments");
  }
  const trailer = doc.getTrailer();
  const root = trailer.get("Root");
  if (trailer.get("Info").isIndirect()) claim(trailer.get("Info"), "metadata");
  claim(root.get("Names", "EmbeddedFiles"), "attachments");
  claim(root.get("AcroForm"), "annotations");
  for (const object of all.values()) if (nameOf(object.get("Type")) === "Page") claim(object.get("Annots"), "annotations");
  for (const key of ["Outlines", "StructTreeRoot", "Names", "Dests", "PageLabels", "OCProperties"]) claim(root.get(key), "structure");

  const used: SpaceUsed = { total, images: 0, fonts: 0, content: 0, annotations: 0, structure: 0, attachments: 0, metadata: 0, overhead: 0 };
  const exact = { ...used };
  const guessed = { ...used };
  for (const [num, object] of all) {
    const kind = kinds.get(num) ?? "content";
    const resolved = object;
    // "12 0 obj\n" … "\nendobj\n"
    const wrapping = 18 + String(num).length;
    if (object.isStream()) {
      exact[kind] += numberOf(resolved.get("Length")) + 18;
      guessed[kind] += resolved.toString(true).length + wrapping;
    } else {
      guessed[kind] += resolved.toString(true).length + wrapping;
    }
  }
  const sum = (of: SpaceUsed) => of.images + of.fonts + of.content + of.annotations + of.structure + of.attachments + of.metadata;
  // The small entries are usually packed together and take less than their text; never let them claim more than the file has.
  const room = Math.max(0, total - sum(exact));
  const packing = sum(guessed) > room ? room / Math.max(1, sum(guessed)) : 1;
  for (const kind of ["images", "fonts", "content", "annotations", "structure", "attachments", "metadata"] as const) used[kind] = Math.round(exact[kind] + guessed[kind] * packing);
  used.overhead = Math.max(0, total - sum(used));
  return used;
}

// ---- Pictures ------------------------------------------------------------------

type Matrix = [number, number, number, number, number, number];
const times = (m: Matrix, n: Matrix): Matrix => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3], m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];

interface Placed {
  ref: Obj;
  /** The fewest pixels per inch it is shown at anywhere: where it is shown largest. */
  dpi: number;
}

/** Every picture drawn by the pages, with how finely it is shown. */
export function placedPictures(doc: Doc): Map<number, Placed> {
  const found = new Map<number, Placed>();
  const walk = (source: string, resources: Obj, start: Matrix, depth: number, inside: Set<number>) => {
    let ctm = start;
    const stack: Matrix[] = [];
    const operands: string[] = [];
    for (const { text } of tokens(source)) {
      if (/^[-+.\d]/.test(text) || text.startsWith("/")) {
        operands.push(text);
        if (operands.length > 8) operands.shift();
        continue;
      }
      if (text === "q") stack.push(ctm);
      else if (text === "Q") ctm = stack.pop() ?? ctm;
      else if (text === "cm" && operands.length >= 6) ctm = times(operands.slice(-6).map(Number) as Matrix, ctm);
      else if (text === "Do" && operands.length) {
        const object = resources.get("XObject", operands[operands.length - 1].slice(1));
        const subtype = nameOf(object.get("Subtype"));
        if (subtype === "Image" && object.isIndirect()) {
          const [across, up] = [Math.hypot(ctm[0], ctm[1]), Math.hypot(ctm[2], ctm[3])];
          const [w, h] = [numberOf(object.get("Width")), numberOf(object.get("Height"))];
          if (across > 0.01 && up > 0.01 && w && h) {
            const dpi = Math.min((w / across) * 72, (h / up) * 72);
            const known = found.get(object.asIndirect());
            if (!known) found.set(object.asIndirect(), { ref: object, dpi });
            else known.dpi = Math.min(known.dpi, dpi);
          }
        } else if (subtype === "Form" && object.isStream() && depth < 12 && !(object.isIndirect() && inside.has(object.asIndirect()))) {
          const m = object.get("Matrix");
          const matrix = m.isArray() && m.length === 6 ? ([0, 1, 2, 3, 4, 5].map((k) => numberOf(m.get(k))) as Matrix) : ([1, 0, 0, 1, 0, 0] as Matrix);
          const own = object.get("Resources");
          const within = new Set(inside);
          if (object.isIndirect()) within.add(object.asIndirect());
          walk(readContent(object), own.isDictionary() ? own : resources, times(matrix, ctm), depth + 1, within);
        }
      }
      operands.length = 0;
    }
  };
  const count = doc.countPages();
  for (let i = 0; i < count; i++) {
    const page = doc.findPage(i);
    const contents = page.get("Contents");
    const streams = contents.isArray() ? Array.from({ length: contents.length }, (_, k) => contents.get(k)) : contents.isStream() ? [contents] : [];
    const unit = numberOf(page.get("UserUnit"), 1) || 1;
    try {
      const resources = page.getInheritable("Resources");
      if (resources.isDictionary()) walk(streams.filter((s) => s.isStream()).map(readContent).join("\n"), resources, [unit, 0, 0, unit, 0, 0], 0, new Set());
    } catch {
      // Content that cannot be read leaves its pictures as they are.
    }
  }
  return found;
}

const filtersOf = (image: Obj): string[] => {
  const filter = image.get("Filter");
  return filter.isArray() ? Array.from({ length: filter.length }, (_, k) => nameOf(filter.get(k))) : filter.isName() ? [filter.asName()] : [];
};

/** How many values a color in this space has, for the spaces whose pictures can be remade without changing their colors; 0 for the rest. */
function plainSpace(space: Obj): number {
  const name = space.isArray() ? nameOf(space.get(0)) : nameOf(space);
  if (name === "DeviceGray" || name === "CalGray") return 1;
  if (name === "DeviceRGB" || name === "CalRGB") return 3;
  if (name === "DeviceCMYK") return 4;
  if (name === "ICCBased") return numberOf(space.get(1).get("N"));
  return 0;
}

/** A picture's pixels brought to another size. */
function resized(image: MuPDF.Image, width: number, height: number): MuPDF.Pixmap {
  // Its own pixels, without any mask it has: a mask is brought down on its own.
  const whole = image.toPixmap();
  const plain = new mupdf.Image(whole);
  const out = new mupdf.Pixmap(whole.getColorSpace() ?? mupdf.ColorSpace.DeviceGray, [0, 0, width, height], false);
  out.clear(255);
  const device = new mupdf.DrawDevice(mupdf.Matrix.identity, out);
  try {
    device.fillImage(plain, [width, 0, 0, height, 0, 0], 1);
    device.close();
  } finally {
    device.destroy();
    plain.destroy();
    whole.destroy();
  }
  return out;
}

/** Whether a picture has the many shades of a photograph or a scan, which JPEG suits, and not the few of a drawing, which it smears. */
function manyShades(pixmap: MuPDF.Pixmap): boolean {
  const [n, stride, width, height] = [pixmap.getNumberOfComponents(), pixmap.getStride(), pixmap.getWidth(), pixmap.getHeight()];
  const pixels = pixmap.getPixels();
  const seen = new Set<number>();
  const step = Math.max(1, Math.floor(Math.sqrt((width * height) / 20000)));
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const at = y * stride + x * n;
      let value = 0;
      for (let k = 0; k < n; k++) value = value * 256 + pixels[at + k];
      seen.add(value);
      if (seen.size > (n === 1 ? 48 : 256)) return true;
    }
  }
  return false;
}

const rawLength = (stream: Obj) => numberOf(stream.get("Length"));

/** Put the made picture `from` in the place of `into`, so that all that draws the one now draws the other. */
function replace(doc: Doc, into: Obj, from: Obj, keep: Record<string, Obj | null>) {
  const dict = doc.newDictionary();
  from.forEach((value: Obj, key: string | number) => dict.put(String(key), value));
  for (const [key, value] of Object.entries(keep)) {
    if (value && !value.isNull()) dict.put(key, value);
    else dict.delete(key);
  }
  const data = from.readRawStream();
  into.writeObject(dict);
  into.writeRawStream(data);
}

/** Fewer pixels to the inch than this and letters in black and white look rough: such scans are stored in gray. */
const BLACK_FROM_DPI = 190;

/**
 * Store a scanned page for what it holds. Black on white goes into JBIG2 at
 * its full size; shades of gray go into a gray JPEG, brought down as asked.
 * Returns null for what is not a scan, or not of a kind this can write: that
 * is for `shrink` to deal with.
 */
function storeScan(doc: Doc, ref: Obj, dpi: number, options: OptimizeOptions): boolean | null {
  const [width, height] = [numberOf(ref.get("Width")), numberOf(ref.get("Height"))];
  if (numberOf(ref.get("BitsPerComponent"), 8) !== 8 || filtersOf(ref).includes("JPXDecode")) return null;
  if (["Mask", "SMask", "Decode"].some((key) => !ref.get(key).isNull()) || (ref.get("ImageMask").isBoolean() && ref.get("ImageMask").asBoolean())) return null;
  const values = plainSpace(ref.get("ColorSpace"));
  if (values !== 1 && values !== 3) return null;
  // A scan is of a sheet of paper: four inches each way at least.
  if (dpi < 100 || width < dpi * 4 || height < dpi * 4) return null;

  let image: MuPDF.Image | null = null;
  let pixmap: MuPDF.Pixmap | null = null;
  let small: MuPDF.Pixmap | null = null;
  try {
    image = doc.loadImage(ref);
    if (image.getNumberOfComponents() !== values) return null;
    pixmap = image.toPixmap();
    if (pixmap.getWidth() !== width || pixmap.getHeight() !== height || pixmap.getNumberOfComponents() !== values) return null;
    const gray = grayOf({ data: pixmap.getPixels(), width, height, stride: pixmap.getStride(), values });
    const found = scanKind({ data: pixmap.getPixels(), width, height, stride: pixmap.getStride(), values }, gray, dpi);
    if (found.kind === "other") return null;

    const dict = doc.newDictionary();
    dict.put("Type", doc.newName("XObject"));
    dict.put("Subtype", doc.newName("Image"));
    dict.put("ColorSpace", doc.newName("DeviceGray"));
    let data: Uint8Array;
    if (found.kind === "black" && dpi >= BLACK_FROM_DPI) {
      for (let i = 0; i < gray.length; i++) gray[i] = gray[i] < found.threshold ? 1 : 0;
      data = encodeJbig2(gray, width, height);
      dict.put("Width", width);
      dict.put("Height", height);
      dict.put("BitsPerComponent", 1);
      dict.put("Filter", doc.newName("JBIG2Decode"));
    } else {
      const white = found.kind === "gray" ? found.white : 248;
      const down = options.downsample && dpi > options.downsample.above ? options.downsample.to / dpi : 1;
      const [w, h] = [Math.max(1, Math.round(width * down)), Math.max(1, Math.round(height * down))];
      const sheet = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, width, height], false);
      try {
        // Bare paper is made white, so that its grain takes no room.
        const [to, stride] = [sheet.getPixels(), sheet.getStride()];
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) to[y * stride + x] = gray[y * width + x] >= white ? 255 : gray[y * width + x];
        if (down < 1) {
          const whole = new mupdf.Image(sheet);
          try {
            small = resized(whole, w, h);
          } finally {
            whole.destroy();
          }
        }
        data = (small ?? sheet).asJPEG(Math.max(1, Math.min(100, Math.round(options.jpegQuality ?? 75))), false).slice();
      } finally {
        sheet.destroy();
      }
      dict.put("Width", w);
      dict.put("Height", h);
      dict.put("BitsPerComponent", 8);
      dict.put("Filter", doc.newName("DCTDecode"));
    }
    // Storing a scan anew always wears it a little: only a real saving is worth that.
    if (data.length > rawLength(ref) * 0.9) return null;
    // What says which layer or tag the picture belongs to stays with it.
    for (const key of ["OC", "StructParent", "Metadata"]) if (!ref.get(key).isNull()) dict.put(key, ref.get(key));
    ref.writeObject(dict);
    ref.writeRawStream(data);
    return true;
  } catch {
    return null;
  } finally {
    small?.destroy();
    pixmap?.destroy();
    image?.destroy();
  }
}

/** Bring one picture down, if it is one of a kind that can be and comes out smaller. */
export function shrink(doc: Doc, ref: Obj, dpi: number, options: OptimizeOptions): boolean {
  const dict = ref;
  const [width, height, bits] = [numberOf(dict.get("Width")), numberOf(dict.get("Height")), numberOf(dict.get("BitsPerComponent"), 8)];
  const filters = filtersOf(ref);
  // Left alone: stencils, pictures with parts keyed out or their values turned round, and kinds of file this cannot write again.
  if (dict.get("ImageMask").isBoolean() && dict.get("ImageMask").asBoolean()) return false;
  if (!dict.get("Mask").isNull() || !dict.get("Decode").isNull() || filters.includes("JPXDecode")) return false;
  const space = dict.get("ColorSpace");
  const values = plainSpace(space);
  if (!values) return false;
  const soft = dict.get("SMask");
  if (soft.isStream() && (!soft.get("Matte").isNull() || !soft.get("Decode").isNull())) return false;

  if (bits === 1) {
    if (!options.bitonalTo || values !== 1 || soft.isStream() || dpi <= options.bitonalTo * 1.2) return false;
    return shrinkBitonal(doc, ref, options.bitonalTo / dpi);
  }
  const down = options.downsample && dpi > options.downsample.above ? options.downsample.to / dpi : 1;
  const wasJpeg = filters.includes("DCTDecode");
  // A JPEG that keeps its size is left as it is: storing it again would only wear it.
  if (down >= 1 && (wasJpeg || options.jpegQuality === undefined)) return false;
  const [w, h] = [Math.max(1, Math.round(width * Math.min(1, down))), Math.max(1, Math.round(height * Math.min(1, down)))];

  const image = doc.loadImage(ref);
  let pixmap: MuPDF.Pixmap | null = null;
  try {
    if (image.getNumberOfComponents() !== values) return false;
    pixmap = resized(image, w, h);
    const quality = options.jpegQuality ?? (wasJpeg ? 80 : undefined);
    // CMYK is kept out of JPEG: programs disagree about which way round its values are.
    const asJpeg = quality !== undefined && values !== 4 && (wasJpeg || manyShades(pixmap));
    const fresh = asJpeg ? new mupdf.Image(pixmap.asJPEG(Math.max(1, Math.min(100, Math.round(quality))), false)) : new mupdf.Image(pixmap);
    let made: Obj;
    try {
      made = doc.addImage(fresh);
    } finally {
      fresh.destroy();
    }
    let mask: Obj | null = null;
    let maskSaved = 0;
    if (soft.isStream() && down < 1) {
      // The mask keeps step with the picture it masks.
      const before = rawLength(soft);
      if (shrinkPlain(doc, soft, down)) maskSaved = before - rawLength(soft);
      mask = soft;
    } else if (soft.isStream()) mask = soft;
    // A picture made and not used is simply left: nothing refers to it, so it is not written when the file is saved.
    if (rawLength(made) >= rawLength(ref)) return maskSaved > 0;
    // The picture's own color space stays: its pixels are still in it.
    replace(doc, ref, made, { ColorSpace: space.isArray() ? space : null, SMask: mask, Interpolate: null });
    if (!space.isArray()) ref.put("ColorSpace", space);
    return true;
  } catch {
    return false;
  } finally {
    pixmap?.destroy();
    image.destroy();
  }
}

/** Bring a gray picture (a mask) down by `factor`, losslessly stored. */
function shrinkPlain(doc: Doc, ref: Obj, factor: number): boolean {
  const dict = ref;
  const [w, h] = [Math.max(1, Math.round(numberOf(dict.get("Width")) * factor)), Math.max(1, Math.round(numberOf(dict.get("Height")) * factor))];
  if (numberOf(dict.get("BitsPerComponent"), 8) !== 8 || plainSpace(dict.get("ColorSpace")) !== 1) return false;
  const image = doc.loadImage(ref);
  let pixmap: MuPDF.Pixmap | null = null;
  try {
    pixmap = resized(image, w, h);
    const fresh = new mupdf.Image(pixmap);
    const made = doc.addImage(fresh);
    fresh.destroy();
    replace(doc, ref, made, { ColorSpace: dict.get("ColorSpace"), Interpolate: null });
    return true;
  } catch {
    return false;
  } finally {
    pixmap?.destroy();
    image.destroy();
  }
}

/** Bring a black-and-white picture down by `factor`, keeping it black and white. */
function shrinkBitonal(doc: Doc, ref: Obj, factor: number): boolean {
  const dict = ref;
  const [w, h] = [Math.max(1, Math.round(numberOf(dict.get("Width")) * factor)), Math.max(1, Math.round(numberOf(dict.get("Height")) * factor))];
  const image = doc.loadImage(ref);
  let pixmap: MuPDF.Pixmap | null = null;
  try {
    pixmap = resized(image, w, h);
    if (pixmap.getNumberOfComponents() !== 1) return false;
    const [stride, pixels] = [pixmap.getStride(), pixmap.getPixels()];
    const row = Math.ceil(w / 8);
    const packed = new Uint8Array(row * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (pixels[y * stride + x] >= 128) packed[y * row + (x >> 3)] |= 0x80 >> (x & 7);
    // Black and white stored the dense ways scanners use can beat fewer pixels stored plainly: only a real saving is taken.
    if (deflateRaw(packed).length >= rawLength(ref)) return false;
    const fresh = doc.newDictionary();
    for (const [key, value] of Object.entries({ Type: "XObject", Subtype: "Image" })) fresh.put(key, doc.newName(value));
    fresh.put("Width", w);
    fresh.put("Height", h);
    fresh.put("BitsPerComponent", 1);
    fresh.put("ColorSpace", dict.get("ColorSpace"));
    ref.writeObject(fresh);
    // Written plain; it is packed when the file is saved.
    ref.writeStream(packed);
    return true;
  } catch {
    return false;
  } finally {
    pixmap?.destroy();
    image.destroy();
  }
}

// ---- The rest ------------------------------------------------------------------

function discard(doc: Doc, what: NonNullable<OptimizeOptions["discard"]>) {
  const kinds: HiddenKind[] = [];
  if (what.thumbnails) kinds.push("thumbnails");
  if (what.metadata) kinds.push("metadata");
  if (what.bookmarks) kinds.push("bookmarks");
  if (what.attachments) kinds.push("attachments");
  if (what.scripts) kinds.push("scripts");
  if (kinds.length) sanitize.remove(doc, kinds);
  const root = doc.getTrailer().get("Root");
  if (what.tags) {
    root.delete("StructTreeRoot");
    root.delete("MarkInfo");
  }
  if (what.privateData) {
    // What this app keeps of its own headers, watermarks and the like stays, so that they can still be changed.
    const ours = root.get("PieceInfo", APP);
    if (ours.isNull()) root.delete("PieceInfo");
    else {
      const kept = doc.newDictionary();
      kept.put(APP, ours);
      root.put("PieceInfo", kept);
    }
  }
  if (!what.tags && !what.privateData && !what.alternateImages) return;
  for (const [, object] of objects(doc)) {
    const resolved = object;
    if (!resolved.isDictionary()) continue;
    const [type, subtype] = [nameOf(resolved.get("Type")), nameOf(resolved.get("Subtype"))];
    if (what.tags) {
      resolved.delete("StructParents");
      if (type !== "StructElem") resolved.delete("StructParent");
    }
    if (what.privateData && (type === "Page" || subtype === "Form" || subtype === "Image")) resolved.delete("PieceInfo");
    if (what.alternateImages && subtype === "Image") {
      resolved.delete("Alternates");
      resolved.delete("OPI");
    }
  }
}

function check(options: OptimizeOptions) {
  const within = (n: number, low: number, high: number) => Number.isFinite(n) && n >= low && n <= high;
  const { downsample, jpegQuality, bitonalTo } = options;
  if (downsample && (!within(downsample.to, 36, 1200) || !within(downsample.above, downsample.to, 4800))) throw new Error("The program can decrease images to between 36 and 1200 pixels per inch. The start value must not be less than the target value.");
  if (jpegQuality !== undefined && !within(jpegQuality, 1, 100)) throw new Error("The JPEG quality must be between 1 and 100.");
  if (bitonalTo !== undefined && !within(bitonalTo, 72, 2400)) throw new Error("The program can decrease black-and-white images to between 72 and 2400 pixels per inch.");
}

/**
 * Make `doc` smaller as asked and return its bytes. `doc` is changed and must
 * not be used afterwards: hand in a copy.
 */
export function optimize(doc: Doc, options: OptimizeOptions): { bytes: Uint8Array; images: number; fonts: number } {
  check(options);
  if (options.flatten?.forms || options.flatten?.comments) doc.bake(!!options.flatten.comments, !!options.flatten.forms);
  if (options.discard) discard(doc, options.discard);

  let images = 0;
  if (options.downsample || options.jpegQuality !== undefined || options.bitonalTo || options.scans) {
    for (const { ref, dpi } of placedPictures(doc).values()) if ((options.scans ? storeScan(doc, ref, dpi, options) : null) ?? shrink(doc, ref, dpi, options)) images++;
  }

  let fonts = 0;
  if (options.subsetFonts) {
    const files = () => {
      const sizes = new Map<number, number>();
      for (const [, object] of objects(doc)) {
        if (nameOf(object.get("Type")) !== "FontDescriptor") continue;
        for (const key of ["FontFile", "FontFile2", "FontFile3"]) {
          const file = object.get(key);
          if (file.isIndirect() && file.isStream()) sizes.set(file.asIndirect(), file.readStream().getLength());
        }
      }
      return sizes;
    };
    const before = [...files().values()].sort((a, b) => a - b);
    doc.subsetFonts();
    const after = [...files().values()].sort((a, b) => a - b);
    // Subsetting writes each font anew, so they are matched by size, smallest first.
    fonts = after.filter((size, i) => size < (before[i] ?? 0)).length;
  }

  const save = `garbage=${options.removeUnused ? 4 : 1},compress=yes,compress-fonts=yes,compress-images=yes,objstms=yes`;
  const buffer = doc.saveToBuffer(save);
  return { bytes: buffer.asUint8Array().slice(), images, fonts };
}
