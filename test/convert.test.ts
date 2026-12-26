import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import type { AnnotSpec } from "../src/engine/types";
import { matchesGolden, mupdf, openFixture, validatePdf } from "./helpers";

/** A picture file read back: its size, resolution and pixels as RGBA. */
function read(bytes: Uint8Array) {
  const image = new mupdf.Image(bytes);
  const pixmap = image.toPixmap();
  const alpha = !!pixmap.getAlpha();
  const rgb = pixmap.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, alpha);
  const from = rgb.getPixels();
  const [width, height] = [image.getWidth(), image.getHeight()];
  const pixels = new Uint8Array(width * height * 4).fill(255);
  for (let i = 0, j = 0; i < pixels.length; i += 4, j += alpha ? 4 : 3) pixels.set(from.subarray(j, j + (alpha ? 4 : 3)), i);
  const out = { width, height, dpi: image.getXResolution(), components: pixmap.getNumberOfComponents(), alpha, pixels };
  return { ...out, at: (x: number, y: number) => [...out.pixels.subarray((y * out.width + x) * 4, (y * out.width + x) * 4 + 4)] };
}

/** An uncompressed TIFF holding one small gray picture for each shade given. */
function tiff(shades: number[], width = 20, height = 10): Uint8Array {
  const entries = 9;
  const each = 2 + entries * 12 + 4 + width * height;
  const out = new Uint8Array(8 + each * shades.length);
  const view = new DataView(out.buffer);
  out.set([0x49, 0x49, 42, 0]);
  view.setUint32(4, 8, true);
  shades.forEach((shade, n) => {
    const at = 8 + each * n;
    const data = at + 2 + entries * 12 + 4;
    view.setUint16(at, entries, true);
    const tags: [number, number, number][] = [
      [256, 4, width], [257, 4, height], [258, 3, 8], [259, 3, 1], [262, 3, 1], [273, 4, data], [277, 3, 1], [278, 4, height], [279, 4, width * height],
    ];
    tags.forEach(([tag, type, value], i) => {
      const e = at + 2 + i * 12;
      view.setUint16(e, tag, true);
      view.setUint16(e + 2, type, true);
      view.setUint32(e + 4, 1, true);
      if (type === 3) view.setUint16(e + 8, value, true);
      else view.setUint32(e + 8, value, true);
    });
    view.setUint32(at + 2 + entries * 12, n + 1 < shades.length ? at + each : 0, true);
    out.fill(shade, data, data + width * height);
  });
  return out;
}

describe("pictures of pages", () => {
  it("draws a page as a PNG at the resolution asked for", () => {
    const { engine } = openFixture("sample.pdf");
    const png = read(engine.exportImage(0, { format: "png", dpi: 144 }));
    expect([png.width, png.height, png.dpi]).toEqual([1224, 1584, 144]);
    expect(png.alpha).toBe(false);
    expect(matchesGolden("convert-page-png", { width: png.width, height: png.height, pixels: png.pixels.buffer as ArrayBuffer })).toBe(true);
  });

  it("draws a page as a JPEG, in gray when asked", () => {
    const { engine } = openFixture("sample.pdf");
    const bytes = engine.exportImage(1, { format: "jpeg", dpi: 72, quality: 60, gray: true });
    expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    const jpeg = read(bytes);
    expect([jpeg.width, jpeg.height, jpeg.components]).toEqual([612, 792, 1]);
    expect(engine.exportImage(1, { format: "jpeg", dpi: 72, quality: 95 }).length).toBeGreaterThan(bytes.length);
  });

  it("leaves the paper out of a transparent PNG", () => {
    const { engine } = openFixture("sample.pdf");
    const png = read(engine.exportImage(0, { format: "png", dpi: 72, transparent: true }));
    expect(png.alpha).toBe(true);
    // A corner of the page has nothing on it; the heading has ink.
    expect(png.at(5, 5)[3]).toBe(0);
    expect(png.pixels.some((v, i) => i % 4 === 3 && v === 255)).toBe(true);
  });

  it("leaves comments out when only the content is wanted", () => {
    const { engine } = openFixture("sample.pdf");
    const square: AnnotSpec = { type: "Square", rect: [300, 400, 400, 500], color: [1, 0, 0], width: 6 };
    engine.addAnnotation(0, square);
    const red = (p: number[]) => p[0] > 200 && p[1] < 60 && p[2] < 60;
    expect(red(read(engine.exportImage(0, { format: "png", dpi: 72 })).at(300, 450))).toBe(true);
    expect(red(read(engine.exportImage(0, { format: "png", dpi: 72, contentOnly: true })).at(300, 450))).toBe(false);
  });

  it("refuses a resolution no picture could be drawn at", () => {
    const { engine } = openFixture("sample.pdf");
    expect(() => engine.exportImage(0, { format: "png", dpi: 0 })).toThrow(/resolution/);
    expect(() => engine.exportImage(9, { format: "png", dpi: 72 })).toThrow(/out of range/);
  });
});

describe("text of pages", () => {
  it("gives the text of the pages asked for, with a form feed between", () => {
    const { engine } = openFixture("sample.pdf");
    const text = engine.exportText([0, 2], { between: "formFeed" });
    const pages = text.split("\f");
    expect(pages).toHaveLength(2);
    expect(pages[0]).toContain("Sample page 1");
    expect(pages[0]).toContain("The quick brown fox jumps over the lazy dog.");
    expect(pages[1]).toContain("Sample page 3");
    expect(text).not.toContain("Sample page 2");
    expect(text).not.toMatch(/\n\n\n|[ \t]\n/);
  });

  it("names each page, and ends lines as Windows does, when asked", () => {
    const { engine } = openFixture("sample.pdf");
    const text = engine.exportText([1], { between: "heading", newline: "\r\n" });
    expect(text.startsWith("--- Page 2 ---\r\n")).toBe(true);
    expect(text.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
  });
});

describe("a document from pictures", () => {
  it("makes each page the size of its picture", () => {
    const { engine } = openFixture("sample.pdf");
    const png = engine.exportImage(0, { format: "png", dpi: 144 });
    const jpeg = engine.exportImage(4, { format: "jpeg", dpi: 72 });
    const pdf = createEngine(mupdf).pdfFromImages([{ bytes: png }, { bytes: jpeg }], { page: "image" });
    expect(validatePdf(pdf).pages).toBe(2);
    const made = createEngine(mupdf);
    const info = made.open(pdf);
    // The PNG says 144 pixels to the inch and the JPEG 72: both come out the size of the page they were drawn from.
    expect(info.pages.map((p) => [Math.round(p.width), Math.round(p.height)])).toEqual([[612, 792], [612, 792]]);
    const [picture] = made.pagePictures(0);
    expect(picture.box.map(Math.round)).toEqual([0, 0, 612, 792]);
    const back = read(picture.bytes);
    expect([back.width, back.height]).toEqual([1224, 1584]);
  });

  it("fits pictures on pages of a set size, turned for wide ones", () => {
    const { engine } = openFixture("sample.pdf");
    const tall = engine.exportImage(0, { format: "png", dpi: 36 });
    const wide = tiff([90], 200, 100);
    const made = createEngine(mupdf);
    const info = made.open(made.pdfFromImages([{ bytes: tall }, { bytes: wide }], { page: { width: 400, height: 600 }, margin: 20, turn: true }));
    expect(info.pages.map((p) => [p.width, p.height])).toEqual([[400, 600], [600, 400]]);
    // As large as fits inside the margins, in the middle.
    const [a] = made.pagePictures(0);
    expect(a.box.map((v) => Math.round(v * 10) / 10)).toEqual([20, 67.1, 380, 532.9]);
    const [b] = made.pagePictures(1);
    expect(b.box.map(Math.round)).toEqual([20, 60, 580, 340]);
  });

  it("makes a page of each picture in a TIFF that holds several", () => {
    const made = createEngine(mupdf);
    const info = made.open(made.pdfFromImages([{ bytes: tiff([0, 128, 255]) }], { page: "image", dpi: 72 }));
    expect(info.pages).toHaveLength(3);
    const shades = [0, 1, 2].map((page) => read(made.exportImage(page, { format: "png", dpi: 72 })).at(3, 3)[0]);
    expect(shades).toEqual([0, 128, 255]);
  });

  it("says which picture could not be read", () => {
    const made = createEngine(mupdf);
    expect(() => made.pdfFromImages([{ bytes: tiff([0]) }, { bytes: new Uint8Array([1, 2, 3, 4]) }], { page: "image" })).toThrow(/Picture 2/);
    expect(() => made.pdfFromImages([], { page: "image" })).toThrow(/no pictures/);
  });
});
