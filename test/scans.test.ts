import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { encodeJbig2 } from "../src/engine/jbig2";
import { grayOf, scanKind } from "../src/engine/scan-kind";
import { makePdf, mupdf, t } from "./helpers";

type Pixmap = InstanceType<typeof mupdf.Pixmap>;

/** The pixels MuPDF reads out of JBIG2 data: 1 for black. */
function decoded(data: Uint8Array, width: number, height: number): Uint8Array {
  const doc = new mupdf.PDFDocument();
  const dict = doc.newDictionary();
  for (const [key, value] of Object.entries({ Type: "XObject", Subtype: "Image", ColorSpace: "DeviceGray", Filter: "JBIG2Decode" })) dict.put(key, doc.newName(value));
  dict.put("Width", width);
  dict.put("Height", height);
  dict.put("BitsPerComponent", 1);
  const pixmap = doc.loadImage(doc.addRawStream(data, dict)).toPixmap();
  const [pixels, stride, n] = [pixmap.getPixels(), pixmap.getStride(), pixmap.getNumberOfComponents()];
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) out[y * width + x] = pixels[y * stride + x * n] < 128 ? 1 : 0;
  return out;
}

function random(seed: number) {
  return () => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff;
}

const LINES = Array.from({ length: 40 }, (_, i) => t("F1", 10, 72, 90 + i * 15, `${i}. The allowable stress is ${(i * 1.3868).toFixed(5)} E-0${i % 10} at 0.05 to 0.${i}5 of the span.`)).join("");

/** A page as a scanner gives it: printed text, slightly soft, with a little grain on the paper. `draw` adds to it, in pixels. */
function scan({ dpi = 200, gray = false, draw }: { dpi?: number; gray?: boolean; draw?: (box: (x: number, y: number, w: number, h: number, color: [number, number, number]) => void) => void } = {}): Pixmap {
  const page = mupdf.Document.openDocument(makePdf([LINES]), "application/pdf").loadPage(0);
  const pixmap = page.toPixmap(mupdf.Matrix.scale(dpi / 72, dpi / 72), gray ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB, false, true);
  const [pixels, stride, n, width, height] = [pixmap.getPixels(), pixmap.getStride(), gray ? 1 : 3, pixmap.getWidth(), pixmap.getHeight()];
  draw?.((x0, y0, w, h, color) => {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) for (let k = 0; k < n; k++) pixels[y * stride + x * n + k] = Math.min(pixels[y * stride + x * n + k], color[k]);
  });
  const next = random(5);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const grain = Math.floor(next() * 5);
      for (let k = 0; k < n; k++) pixels[y * stride + x * n + k] = Math.max(35, pixels[y * stride + x * n + k] - grain);
    }
  }
  pixmap.setResolution(dpi, dpi);
  return pixmap;
}

function kindOf(pixmap: Pixmap, dpi = 200) {
  const pixels = { data: pixmap.getPixels(), width: pixmap.getWidth(), height: pixmap.getHeight(), stride: pixmap.getStride(), values: pixmap.getNumberOfComponents() as 1 | 3 };
  return scanKind(pixels, grayOf(pixels), dpi);
}

const pdfOf = (pixmap: Pixmap) => createEngine(mupdf).pdfFromImages([{ bytes: pixmap.asJPEG(90, false) }], { page: "image" });

function optimized(source: Uint8Array, options: Parameters<ReturnType<typeof createEngine>["optimize"]>[0]) {
  const engine = createEngine(mupdf);
  engine.open(source);
  const result = engine.optimize(options);
  const doc = mupdf.Document.openDocument(result.bytes, "application/pdf").asPDF()!;
  const image = doc.findPage(0).get("Resources", "XObject", "Im0");
  const filter = image.get("Filter");
  return {
    ...result,
    doc,
    filter: filter.isArray() ? filter.get(0).asName() : filter.asName(),
    width: image.get("Width").asNumber(),
    space: String(image.get("ColorSpace")),
  };
}

describe("JBIG2", () => {
  it("gives back every pixel, whatever the picture and its size", () => {
    const next = random(11);
    const patterns: ((x: number, y: number) => number)[] = [
      () => 0,
      () => 1,
      (x, y) => (x + y) & 1,
      () => (next() < 0.5 ? 1 : 0),
      () => (next() < 0.02 ? 1 : 0),
      (_x, y) => ((y >> 3) & 1),
      (x) => ((x >> 2) & 1),
      (x, y) => (Math.hypot(x - 40, y - 30) < 25 ? 1 : 0),
    ];
    for (const [width, height] of [[1, 1], [2, 3], [7, 5], [8, 8], [33, 17], [100, 64], [257, 129]]) {
      for (const pattern of patterns) {
        const pixels = Uint8Array.from({ length: width * height }, (_, i) => pattern(i % width, Math.floor(i / width)));
        const back = decoded(encodeJbig2(pixels, width, height), width, height);
        expect(Buffer.compare(back, pixels), `${width} × ${height}`).toBe(0);
      }
    }
  });

  it("gives back every pixel of a page of print, in little room", () => {
    const page = scan({ dpi: 300, gray: true });
    const [width, height, stride, pixels] = [page.getWidth(), page.getHeight(), page.getStride(), page.getPixels()];
    const black = Uint8Array.from({ length: width * height }, (_, i) => (pixels[Math.floor(i / width) * stride + (i % width)] < 140 ? 1 : 0));
    const data = encodeJbig2(black, width, height);
    expect(Buffer.compare(decoded(data, width, height), black)).toBe(0);
    expect(data.length).toBeLessThan((width * height) / 8 / 15);
  });

  it("refuses a size that is not the picture's", () => {
    expect(() => encodeJbig2(new Uint8Array(10), 4, 4)).toThrow(/size/);
    expect(() => encodeJbig2(new Uint8Array(10), 0, 4)).toThrow(/size/);
  });
});

describe("what a scanned page holds", () => {
  it("knows print on white paper, in color scans and in gray ones", () => {
    expect(kindOf(scan()).kind).toBe("black");
    expect(kindOf(scan({ gray: true })).kind).toBe("black");
    expect(kindOf(scan({ dpi: 300 }), 300).kind).toBe("black");
  });

  it("keeps the grays of a page with a shaded part, light or dark", () => {
    for (const shade of [235, 190, 120, 85]) expect(kindOf(scan({ draw: (box) => box(400, 700, 160, 120, [shade, shade, shade]) })).kind, String(shade)).toBe("gray");
  });

  it("keeps the grays of a dark part with darker lines in it", () => {
    const draw = (box: (x: number, y: number, w: number, h: number, color: [number, number, number]) => void) => {
      box(400, 700, 300, 200, [85, 85, 85]);
      for (let x = 400; x < 700; x += 40) box(x, 700, 4, 200, [40, 40, 40]);
    };
    expect(kindOf(scan({ draw })).kind).toBe("gray");
  });

  it("keeps the grays of faint marks that black and white would lose", () => {
    const draw = (box: (x: number, y: number, w: number, h: number, color: [number, number, number]) => void) => {
      for (let i = 0; i < 6; i++) box(300, 1850 + i * 12, 500, 3, [205, 205, 205]);
    };
    expect(kindOf(scan({ draw })).kind).toBe("gray");
  });

  it("does not take a page with color on it for black and white, however little", () => {
    // A stroke of blue ink, an inch and a half long.
    expect(kindOf(scan({ draw: (box) => box(900, 1900, 300, 4, [40, 60, 190]) })).kind).toBe("other");
  });

  it("does not take a solid black bar for a shade, nor a photograph for a page", () => {
    expect(kindOf(scan({ draw: (box) => box(300, 1900, 600, 80, [0, 0, 0]) })).kind).toBe("black");
    const photo = scan();
    const pixels = photo.getPixels();
    for (let i = 0; i < pixels.length; i++) pixels[i] = (i >> 5) & 0xff;
    expect(kindOf(photo).kind).toBe("other");
  });
});

describe("making scans smaller", () => {
  it("stores a page of print in black and white at its full size", () => {
    const source = pdfOf(scan());
    const result = optimized(source, { scans: true, downsample: { above: 144, to: 96 }, jpegQuality: 55, removeUnused: true });
    expect(result).toMatchObject({ images: 1, filter: "JBIG2Decode", width: 1700, space: "/DeviceGray" });
    expect(result.bytes.length).toBeLessThan(source.length / 8);
    // The page draws as it did: the print is where it was, and the paper is white.
    const draw = (doc: InstanceType<typeof mupdf.Document>) => doc.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false, true).getPixels().slice();
    const [a, b] = [draw(mupdf.Document.openDocument(source, "application/pdf")), draw(result.doc)];
    expect(a.length).toBe(b.length);
    expect(a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length).toBeLessThan(6);
  });

  it("stores a page with a shaded part in gray, brought down as asked", () => {
    const source = pdfOf(scan({ draw: (box) => box(400, 700, 300, 200, [190, 190, 190]) }));
    expect(optimized(source, { scans: true, jpegQuality: 60 })).toMatchObject({ images: 1, filter: "DCTDecode", width: 1700, space: "/DeviceGray" });
    expect(optimized(source, { scans: true, downsample: { above: 144, to: 100 }, jpegQuality: 60 })).toMatchObject({ images: 1, filter: "DCTDecode", width: 850, space: "/DeviceGray" });
  });

  it("does not use black and white where there are too few pixels for it", () => {
    expect(optimized(pdfOf(scan({ dpi: 130 })), { scans: true, jpegQuality: 40 }).filter).toBe("DCTDecode");
  });

  it("leaves color in color, and leaves scans alone unless asked", () => {
    const color = pdfOf(scan({ draw: (box) => box(400, 700, 300, 200, [200, 40, 40]) }));
    expect(optimized(color, { scans: true })).toMatchObject({ images: 0, filter: "DCTDecode", space: expect.not.stringContaining("DeviceGray") });
    expect(optimized(pdfOf(scan()), { jpegQuality: 60 })).toMatchObject({ images: 0, filter: "DCTDecode", space: expect.not.stringContaining("DeviceGray") });
  });
});
