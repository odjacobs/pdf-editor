import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { makePdf, mupdf, openFixture, t, validatePdf } from "./helpers";

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = InstanceType<typeof mupdf.PDFObject>;

/** A picture with the many shades of a photograph: slow slopes of color with grain over them. */
function photo(width: number, height: number, gray = false) {
  const pixmap = new mupdf.Pixmap(gray ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false);
  const [pixels, stride, n] = [pixmap.getPixels(), pixmap.getStride(), gray ? 1 : 3];
  let seed = 7;
  const grain = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 16) % 24;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = y * stride + x * n;
      pixels[at] = Math.min(255, (x * 200) / width + grain());
      if (!gray) {
        pixels[at + 1] = Math.min(255, (y * 200) / height + grain());
        pixels[at + 2] = Math.min(255, ((x + y) * 100) / (width + height) + grain());
      }
    }
  }
  return pixmap;
}

/** A picture with a drawing's few flat colors. */
function drawing(width: number, height: number) {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false);
  const [pixels, stride] = [pixmap.getPixels(), pixmap.getStride()];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) pixels.set((x >> 6) % 2 === (y >> 6) % 2 ? [255, 255, 255] : [200, 30, 30], y * stride + x * 3);
  return pixmap;
}

/** A page with pictures drawn on it: each at a place and size in points, measured from the top-left. */
function withPictures(pictures: { make: (doc: Doc) => Obj; boxes: [number, number, number, number][] }[], words = "A page with pictures") {
  return makePdf([t("F1", 12, 72, 60, words)], (doc, page) => {
    const names = doc.newDictionary();
    let content = "";
    pictures.forEach((picture, n) => {
      names.put(`Im${n}`, picture.make(doc));
      for (const [x, top, w, h] of picture.boxes) content += `q ${w} 0 0 ${h} ${x} ${792 - top - h} cm /Im${n} Do Q\n`;
    });
    page.get("Resources").put("XObject", names);
    const both = doc.newArray();
    both.push(page.get("Contents"));
    both.push(doc.addStream(content, doc.newDictionary()));
    page.put("Contents", both);
  });
}

const added = (pixmap: InstanceType<typeof mupdf.Pixmap>, jpeg = false) => (doc: Doc) => doc.addImage(jpeg ? new mupdf.Image(pixmap.asJPEG(92, false)) : new mupdf.Image(pixmap));

function opened(bytes: Uint8Array) {
  const engine = createEngine(mupdf);
  engine.open(bytes);
  return engine;
}

/** The pictures of a saved file's first page: size, how stored, and whether masked. */
function picturesOf(bytes: Uint8Array) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;
  const names = doc.findPage(0).get("Resources", "XObject");
  const out: { name: string; width: number; height: number; filter: string; mask: [number, number] | null; bits: number }[] = [];
  names.forEach((image: Obj, name: string | number) => {
    const filter = image.get("Filter");
    const mask = image.get("SMask");
    out.push({
      name: String(name),
      width: image.get("Width").asNumber(),
      height: image.get("Height").asNumber(),
      filter: filter.isName() ? filter.asName() : filter.isArray() ? filter.get(0).asName() : "",
      mask: mask.isStream() ? [mask.get("Width").asNumber(), mask.get("Height").asNumber()] : null,
      bits: image.get("BitsPerComponent").asNumber(),
    });
  });
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** How far apart two renderings of a page are, on average, of 255. */
function difference(a: Uint8Array, b: Uint8Array): number {
  const render = (bytes: Uint8Array) => {
    const doc = mupdf.Document.openDocument(bytes, "application/pdf");
    const pixmap = doc.loadPage(0).toPixmap([0.5, 0, 0, 0.5, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true);
    return pixmap.getPixels().slice();
  };
  const [x, y] = [render(a), render(b)];
  expect(x.length).toBe(y.length);
  let total = 0;
  for (let i = 0; i < x.length; i++) total += Math.abs(x[i] - y[i]);
  return total / x.length;
}

describe("what takes up a file's room", () => {
  it("adds up to the file, with pictures counted as pictures", () => {
    const engine = opened(withPictures([{ make: added(photo(600, 400)), boxes: [[72, 100, 300, 200]] }]));
    const used = engine.spaceUsed();
    const { total, ...parts } = used;
    expect(Object.values(parts).reduce((sum, n) => sum + n, 0)).toBe(total);
    expect(used.images).toBeGreaterThan(total * 0.8);
    expect(used.fonts).toBeGreaterThan(0);
    expect(used.content).toBeGreaterThan(0);
    expect(used.attachments).toBe(0);
  });

  it("counts bookmarks, comments and fields, and attachments apart", () => {
    const tier1 = openFixture("tier1.pdf").engine.spaceUsed();
    expect(tier1.structure).toBeGreaterThan(0);
    expect(tier1.annotations).toBeGreaterThan(0);
    const form = openFixture("form.pdf").engine.spaceUsed();
    expect(form.annotations).toBeGreaterThan(form.structure);
    for (const used of [tier1, form]) {
      const { total, ...parts } = used;
      expect(Object.values(parts).reduce((sum, n) => sum + n, 0)).toBe(total);
      expect(Object.values(parts).every((n) => n >= 0)).toBe(true);
    }
  });
});

describe("making a file smaller", () => {
  it("brings down pictures that have more pixels than they are shown with", () => {
    // 1200 pixels across 3 inches: 400 to the inch.
    const source = withPictures([{ make: added(photo(1200, 800)), boxes: [[72, 100, 216, 144]] }]);
    const engine = opened(source);
    const result = engine.optimize({ downsample: { above: 225, to: 150 }, removeUnused: true });
    expect(result.images).toBe(1);
    expect(picturesOf(result.bytes)).toMatchObject([{ width: 450, height: 300, filter: "FlateDecode" }]);
    expect(result.bytes.length).toBeLessThan(source.length / 3);
    expect(result.after.images).toBeLessThan(result.before.images / 3);
    expect(result.after.total).toBe(result.bytes.length);
    expect(validatePdf(result.bytes).text[0]).toContain("A page with pictures");
    expect(difference(source, result.bytes)).toBeLessThan(3);
    // The open document is as it was.
    expect(engine.optimize({}).images).toBe(0);
    expect(picturesOf(engine.save({ optimize: true }).bytes!)).toMatchObject([{ width: 1200, height: 800 }]);
  });

  it("leaves pictures alone that are not above the mark, and goes by where a picture is shown largest", () => {
    const pictures = [
      // 400 to the inch where small, 100 where large: it is needed at its full size.
      { make: added(photo(600, 400)), boxes: [[72, 100, 108, 72], [72, 300, 432, 288]] as [number, number, number, number][] },
      // 200 to the inch: under the mark.
      { make: added(photo(400, 400)), boxes: [[300, 100, 144, 144]] as [number, number, number, number][] },
    ];
    const result = opened(withPictures(pictures)).optimize({ downsample: { above: 225, to: 150 } });
    expect(result.images).toBe(0);
    expect(picturesOf(result.bytes)).toMatchObject([{ width: 600, height: 400 }, { width: 400, height: 400 }]);
  });

  it("writes a sound file when a picture comes out no smaller and is left as it was", () => {
    // A scanned line of text packs down to almost nothing: fewer pixels stored anew are more bytes, not fewer.
    const text = mupdf.Document.openDocument(makePdf([t("F1", 16, 72, 100, "Every pallet is counted twice.")]), "application/pdf");
    const scan = text.loadPage(0).toPixmap(mupdf.Matrix.scale(200 / 72, 200 / 72), mupdf.ColorSpace.DeviceGray, false, true);
    scan.setResolution(200, 200);
    const source = createEngine(mupdf).pdfFromImages([{ bytes: scan.asPNG() }], { page: "image" });
    for (const removeUnused of [false, true]) {
      const result = opened(source).optimize({ downsample: { above: 144, to: 96 }, jpegQuality: 55, bitonalTo: 200, subsetFonts: true, removeUnused });
      expect(result.images).toBe(0);
      expect(picturesOf(result.bytes)).toMatchObject([{ width: 1700, height: 2200 }]);
      expect(result.after.images).toBeGreaterThan(result.after.total / 2);
      expect(result.after.total).toBe(result.bytes.length);
      validatePdf(result.bytes);
      expect(difference(source, result.bytes)).toBe(0);
    }
  });

  it("stores photographs as JPEG when asked, and drawings as they were", () => {
    const source = withPictures([
      { make: added(photo(600, 400)), boxes: [[72, 100, 300, 200]] },
      { make: added(drawing(600, 400)), boxes: [[72, 320, 300, 200]] },
    ]);
    const result = opened(source).optimize({ jpegQuality: 75 });
    expect(result.images).toBe(1);
    expect(picturesOf(result.bytes)).toMatchObject([
      { width: 600, height: 400, filter: "DCTDecode" },
      { width: 600, height: 400, filter: "FlateDecode" },
    ]);
    expect(result.bytes.length).toBeLessThan(source.length / 2);
    expect(difference(source, result.bytes)).toBeLessThan(4);
    validatePdf(result.bytes);
  });

  it("keeps a JPEG a JPEG when it is brought down, and does not store one again that keeps its size", () => {
    const source = withPictures([{ make: added(photo(1200, 800), true), boxes: [[72, 100, 216, 144]] }]);
    const kept = opened(source).optimize({ jpegQuality: 60 });
    expect(kept.images).toBe(0);
    const result = opened(source).optimize({ downsample: { above: 225, to: 150 } });
    expect(picturesOf(result.bytes)).toMatchObject([{ width: 450, height: 300, filter: "DCTDecode" }]);
    expect(result.bytes.length).toBeLessThan(source.length / 2);
  });

  it("brings a picture's mask down with it", () => {
    const make = (doc: Doc) => {
      const mask = new mupdf.Image(photo(800, 800, true));
      return doc.addImage(new mupdf.Image(photo(800, 800), mask));
    };
    const source = withPictures([{ make, boxes: [[72, 100, 144, 144]] }]);
    expect(picturesOf(source)).toMatchObject([{ width: 800, mask: [800, 800] }]);
    const result = opened(source).optimize({ downsample: { above: 225, to: 150 } });
    expect(picturesOf(result.bytes)).toMatchObject([{ width: 300, height: 300, mask: [300, 300] }]);
    expect(difference(source, result.bytes)).toBeLessThan(3);
    validatePdf(result.bytes);
  });

  it("brings black-and-white pictures down only when asked, and keeps them black and white", () => {
    const make = (doc: Doc) => {
      // Stripes eight pixels wide, a bit for each pixel.
      const [w, h] = [1600, 1600];
      const data = new Uint8Array((w / 8) * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w / 8; x++) data[y * (w / 8) + x] = (x + (y >> 3)) % 2 ? 0xff : 0x00;
      const dict = doc.newDictionary();
      dict.put("Type", doc.newName("XObject"));
      dict.put("Subtype", doc.newName("Image"));
      dict.put("Width", w);
      dict.put("Height", h);
      dict.put("BitsPerComponent", 1);
      dict.put("ColorSpace", doc.newName("DeviceGray"));
      return doc.addStream(data, dict);
    };
    // 1600 pixels across 2 inches: 800 to the inch.
    const source = withPictures([{ make, boxes: [[72, 100, 144, 144]] }]);
    expect(opened(source).optimize({ downsample: { above: 225, to: 150 } }).images).toBe(0);
    const result = opened(source).optimize({ bitonalTo: 400 });
    expect(result.images).toBe(1);
    expect(picturesOf(result.bytes)).toMatchObject([{ width: 800, height: 800, bits: 1 }]);
    expect(difference(source, result.bytes)).toBeLessThan(3);
    validatePdf(result.bytes);
  });

  it("takes out what is asked, and nothing else", () => {
    const { engine } = openFixture("tier1.pdf");
    expect(engine.outline().length).toBeGreaterThan(0);
    const plain = engine.optimize({});
    const less = engine.optimize({ discard: { bookmarks: true, metadata: true, thumbnails: true, scripts: true, privateData: true, tags: true, alternateImages: true }, removeUnused: true });
    const reopened = (bytes: Uint8Array) => opened(bytes);
    expect(reopened(plain.bytes).outline().length).toBeGreaterThan(0);
    expect(reopened(less.bytes).outline()).toHaveLength(0);
    expect(less.after.structure).toBeLessThan(plain.after.structure);
    expect(less.bytes.length).toBeLessThan(plain.bytes.length);
    const [a, b] = [validatePdf(plain.bytes), validatePdf(less.bytes)];
    expect(b.pages).toBe(a.pages);
    expect(b.text).toEqual(a.text);
  });

  it("draws fields and comments into their pages when asked", () => {
    const { engine } = openFixture("form.pdf");
    expect(engine.allFields().length).toBeGreaterThan(0);
    const result = engine.optimize({ flatten: { forms: true, comments: true } });
    expect(opened(result.bytes).allFields()).toHaveLength(0);
    expect(difference(engine.save({ optimize: true }).bytes!, result.bytes)).toBeLessThan(1);
    validatePdf(result.bytes);
  });

  const systemFont = ["C:\\Windows\\Fonts\\arial.ttf", "/System/Library/Fonts/Supplemental/Arial.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"].find((file) => fs.existsSync(file));
  it.skipIf(!systemFont)("cuts fonts down to the characters used", () => {
    const whole = makePdf([""], (doc, page) => {
      const font = doc.addFont(new mupdf.Font("Whole", fs.readFileSync(systemFont!)));
      const fonts = doc.newDictionary();
      fonts.put("W", font);
      page.get("Resources").put("Font", fonts);
      // Glyphs by number, as this kind of font has them: any few will do.
      page.put("Contents", doc.addStream("BT /W 14 Tf 72 700 Td <002400250026> Tj ET\n", doc.newDictionary()));
    });
    const result = opened(whole).optimize({ subsetFonts: true, removeUnused: true });
    expect(result.fonts).toBe(1);
    expect(result.after.fonts).toBeLessThan(result.before.fonts / 5);
    expect(difference(whole, result.bytes)).toBe(0);
    validatePdf(result.bytes);
  });

  it("refuses settings that make no sense", () => {
    const { engine } = openFixture("sample.pdf");
    expect(() => engine.optimize({ downsample: { above: 100, to: 150 } })).toThrow(/pixels per inch/);
    expect(() => engine.optimize({ jpegQuality: 0 })).toThrow(/quality/);
    expect(() => engine.optimize({ bitonalTo: 10 })).toThrow(/black-and-white/);
  });
});
