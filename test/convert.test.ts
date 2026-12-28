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

/** An uncompressed TIFF holding one small gray picture for each shade given, each stating `orientation` when one is given. */
function tiff(shades: number[], width = 20, height = 10, orientation = 0): Uint8Array {
  const entries = orientation ? 10 : 9;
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
      [256, 4, width], [257, 4, height], [258, 3, 8], [259, 3, 1], [262, 3, 1], [273, 4, data], ...(orientation ? [[274, 3, orientation] as [number, number, number]] : []), [277, 3, 1], [278, 4, height], [279, 4, width * height],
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

  it("puts a picture upright when its file says how it is to be turned", () => {
    // Stored 40 wide and 20 tall: red in its top left quarter, blue in its top right, white below.
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 20], false);
    pixmap.clear(255);
    const pixels = pixmap.getPixels();
    for (let y = 0; y < 10; y++) for (let x = 0; x < 40; x++) pixels.set(x < 20 ? [255, 0, 0] : [0, 0, 255], (y * 40 + x) * 3);
    pixmap.setResolution(72, 72);
    const jpeg = pixmap.asJPEG(95, false);
    const png = pixmap.asPNG();
    /** An EXIF block that states an orientation and nothing else. */
    const exif = (orientation: number) => [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0];
    const inJpeg = (orientation: number) => {
      const block = [0x45, 0x78, 0x69, 0x66, 0, 0, ...exif(orientation)];
      return new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, block.length + 2, ...block, ...jpeg.subarray(2)]);
    };
    const inPng = (orientation: number) => {
      // Straight after the header chunk, which ends 33 bytes in. Nothing reads the checksum.
      const block = exif(orientation);
      return new Uint8Array([...png.subarray(0, 33), 0, 0, 0, block.length, 0x65, 0x58, 0x49, 0x66, ...block, 0, 0, 0, 0, ...png.subarray(33)]);
    };
    // Where the red and the blue quarter are seen, for each orientation.
    const seen: Record<number, [string, string]> = {
      1: ["top left", "top right"], 2: ["top right", "top left"], 3: ["bottom right", "bottom left"], 4: ["bottom left", "bottom right"],
      5: ["top left", "bottom left"], 6: ["top right", "bottom right"], 7: ["bottom right", "top right"], 8: ["bottom left", "top left"],
    };
    const made = createEngine(mupdf);
    const colour = ([r, , b]: number[]) => (r > 200 && b < 80 ? "red" : b > 200 && r < 80 ? "blue" : "other");
    for (const [name, wrap] of [["JPEG", inJpeg], ["PNG", inPng], ["TIFF", (o: number) => tiff([90], 40, 20, o)]] as const) {
      for (let orientation = 1; orientation <= 8; orientation++) {
        const info = made.open(made.pdfFromImages([{ bytes: wrap(orientation) }], { page: "image", dpi: 72 }));
        const [width, height] = orientation >= 5 ? [20, 40] : [40, 20];
        // A TIFF that states no resolution is taken at 96 to the inch.
        const points = name === "TIFF" ? 0.75 : 1;
        expect([info.pages[0].width, info.pages[0].height], `${name} ${orientation}`).toEqual([width * points, height * points]);
        if (name === "TIFF") continue;
        const page = read(made.exportImage(0, { format: "png", dpi: 72 }));
        const at = (corner: string) => page.at(corner.endsWith("left") ? width / 4 : (width * 3) / 4, corner.startsWith("top") ? height / 4 : (height * 3) / 4);
        expect([colour(at(seen[orientation][0])), colour(at(seen[orientation][1]))], `${name} ${orientation}`).toEqual(["red", "blue"]);
      }
    }
    // A page of a set size is turned for how the picture is seen, not how it is stored.
    const fitted = made.open(made.pdfFromImages([{ bytes: inJpeg(6) }], { page: { width: 400, height: 600 }, turn: true }));
    expect([fitted.pages[0].width, fitted.pages[0].height]).toEqual([400, 600]);
    expect(made.pagePictures(0)[0].box.map(Math.round)).toEqual([50, 0, 350, 600]);
  });

  it("gives each picture in a TIFF its own orientation, and ignores one that makes no sense", () => {
    const made = createEngine(mupdf);
    const sizes = (bytes: Uint8Array) => made.open(made.pdfFromImages([{ bytes }], { page: "image", dpi: 72 })).pages.map((p) => [p.width, p.height]);
    // Two pictures in one file: the first upright, the second on its side.
    const [upright, turned] = [tiff([0], 40, 20, 1), tiff([0], 40, 20, 6)];
    const both = new Uint8Array(upright.length + turned.length - 8);
    both.set(upright);
    both.set(turned.subarray(8), upright.length);
    const view = new DataView(both.buffer);
    const shift = upright.length - 8;
    // The first directory points on to the second, whose own picture data has moved by the first's length.
    view.setUint32(8 + 2 + 10 * 12, upright.length, true);
    for (let i = 0; i < 10; i++) if (view.getUint16(upright.length + 2 + i * 12, true) === 273) view.setUint32(upright.length + 2 + i * 12 + 8, view.getUint32(upright.length + 2 + i * 12 + 8, true) + shift, true);
    // 40 by 20 pixels at the 96 to the inch a TIFF is taken at when it states none.
    expect(sizes(both)).toEqual([[30, 15], [15, 30]]);
    expect(sizes(tiff([0], 40, 20, 9))).toEqual([[30, 15]]);
  });

  it("says which picture could not be read", () => {
    const made = createEngine(mupdf);
    expect(() => made.pdfFromImages([{ bytes: tiff([0]) }, { bytes: new Uint8Array([1, 2, 3, 4]) }], { page: "image" })).toThrow(/Picture 2/);
    expect(() => made.pdfFromImages([], { page: "image" })).toThrow(/no pictures/);
  });
});
