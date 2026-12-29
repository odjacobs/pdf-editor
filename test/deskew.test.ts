/// Straightening scanned pages: finding the tilt of a page from an image of
/// it, and the engine's part, which turns what is on the page.
import { describe, expect, it } from "vitest";
import { measureTilt, tiltFor, tiltStatus, toStraighten, type GrayImage, type TiltEntry } from "../src/engine/deskew";
import { createEngine } from "../src/engine/engine";
import { ALL_PERMISSIONS } from "../src/engine/security";
import { makePdf, mupdf, t, validatePdf } from "./helpers";

const WORDS = "the quick brown fox jumps over the lazy dog and then it runs back to the farm before the rain starts again";

/** Lines of text as a page of a letter has them. */
const lines = (count = 36) =>
  Array.from({ length: count }, (_, i) => t("F1", 11, 72, 90 + i * 17, WORDS.slice((i * 7) % 20, 60 + ((i * 13) % 40)))).join("");

/** Content turned about the middle of a US Letter page, so that it shows tilted clockwise by `degrees`. */
function tilted(content: string, degrees: number, [cx, cy] = [306, 396]): string {
  const [cos, sin] = [Math.cos((-degrees * Math.PI) / 180), Math.sin((-degrees * Math.PI) / 180)];
  const n = (v: number) => v.toFixed(6);
  return `q ${n(cos)} ${n(sin)} ${n(-sin)} ${n(cos)} ${n(cx - cos * cx + sin * cy)} ${n(cy - sin * cx - cos * cy)} cm\n${content}Q\n`;
}

/** The same pages as images only, as a scanner gives them. */
function imagePdf(source: Uint8Array, dpi = 200): Uint8Array {
  const from = mupdf.Document.openDocument(source, "application/pdf");
  const doc = new mupdf.PDFDocument();
  for (let i = 0; i < from.countPages(); i++) {
    const pixmap = from.loadPage(i).toPixmap(mupdf.Matrix.scale(dpi / 72, dpi / 72), mupdf.ColorSpace.DeviceGray, false, false);
    const resources = doc.newDictionary();
    const images = doc.newDictionary();
    images.put("Im", doc.addImage(new mupdf.Image(pixmap)));
    resources.put("XObject", images);
    doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, resources, "q 612 0 0 792 0 0 cm /Im Do Q"));
  }
  return doc.saveToBuffer("compress").asUint8Array().slice();
}

const scan = (...degrees: number[]) => imagePdf(makePdf(degrees.map((d) => tilted(lines(), d))));

const opened = (bytes: Uint8Array, password?: string) => {
  const engine = createEngine(mupdf);
  engine.open(bytes, password);
  return engine;
};

/** The image streams of a file as they are stored, by object number. */
function imageStreams(bytes: Uint8Array): Map<number, string> {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf") as InstanceType<typeof mupdf.PDFDocument>;
  const found = new Map<number, string>();
  for (let n = 1; n < doc.countObjects(); n++) {
    const object = doc.newIndirect(n);
    if (!object.isStream()) continue;
    const subtype = object.get("Subtype");
    if (subtype.isName() && subtype.asName() === "Image") found.set(n, Buffer.from(object.readRawStream().asUint8Array()).toString("base64"));
  }
  return found;
}

const ANGLES = [-7, -2.3, -0.4, 0, 0.6, 3.1, 8];

describe("finding the tilt", () => {
  it("measures the tilt of images of pages", () => {
    const engine = opened(scan(...ANGLES));
    const began = performance.now();
    const found = ANGLES.map((_, page) => engine.measureTilt(page));
    console.log(`Measured ${ANGLES.length} images of pages in ${(performance.now() - began).toFixed(0)} ms`);
    found.forEach((tilt, i) => {
      expect(tilt, `page tilted ${ANGLES[i]}`).not.toBeNull();
      expect(Math.abs(tilt!.degrees - ANGLES[i]), `page tilted ${ANGLES[i]} measured ${tilt!.degrees}`).toBeLessThan(0.15);
      expect(tilt!.confidence).toBeGreaterThan(3);
    });
  });

  it("measures the tilt of pages of text", () => {
    const engine = opened(makePdf(ANGLES.map((d) => tilted(lines(), d))));
    ANGLES.forEach((angle, page) => expect(Math.abs(engine.measureTilt(page)!.degrees - angle), `page tilted ${angle}`).toBeLessThan(0.15));
  });

  it("measures the image alone in a few milliseconds", () => {
    const doc = mupdf.Document.openDocument(scan(3.1), "application/pdf");
    const pixmap = doc.loadPage(0).toPixmap(mupdf.Matrix.scale(100 / 72, 100 / 72), mupdf.ColorSpace.DeviceGray, false, false);
    const image: GrayImage = { pixels: new Uint8Array(pixmap.getPixels()), width: pixmap.getWidth(), height: pixmap.getHeight() };
    expect(pixmap.getStride()).toBe(image.width);
    measureTilt(image);
    const began = performance.now();
    for (let i = 0; i < 10; i++) expect(measureTilt(image)!.degrees).toBeCloseTo(3.1, 0);
    const each = (performance.now() - began) / 10;
    console.log(`The measure of an image of ${image.width} x ${image.height} takes ${each.toFixed(1)} ms`);
    expect(each).toBeLessThan(100);
  });

  it("finds no clear angle on a blank page or a page with few marks", () => {
    const engine = opened(imagePdf(makePdf(["", t("F1", 14, 280, 400, "iv"), tilted(t("F1", 12, 290, 760, "- 7 -"), 4)])));
    expect([0, 1, 2].map((page) => engine.measureTilt(page))).toEqual([null, null, null]);
    const gray: GrayImage = { pixels: new Uint8Array(400 * 500).fill(128), width: 400, height: 500 };
    expect(measureTilt(gray)).toBeNull();
  });

  it("finds no clear angle in marks that are not in lines", () => {
    // The same dots each time: a small generator of numbers.
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const noise: GrayImage = { pixels: new Uint8Array(850 * 1100).fill(255), width: 850, height: 1100 };
    for (let i = 0; i < 40_000; i++) noise.pixels[Math.floor(next() * noise.pixels.length)] = 0;
    expect(measureTilt(noise)).toBeNull();
  });
});

describe("what the program does with each page", () => {
  const entry = (page: number, found: number | null, typed: string | null = null): TiltEntry => ({ page, found: found === null ? null : { degrees: found, confidence: 9 }, typed });

  it("straightens a page with a tilt, and not a straight page or a page with no clear angle", () => {
    const entries = [entry(0, 1.5), entry(1, 0.06), entry(2, null), entry(3, -0.1)];
    expect(entries.map(tiltStatus)).toEqual(["straighten", "straight", "unclear", "straighten"]);
    expect(toStraighten(entries)).toEqual([{ page: 0, degrees: 1.5 }, { page: 3, degrees: -0.1 }]);
  });
  it("uses the angle that the user typed", () => {
    expect(tiltFor(entry(0, 1.5, "2"))).toBe(2);
    expect(tiltFor(entry(0, null, " -3,25 "))).toBe(-3.25);
    expect(tiltFor(entry(0, null, "\u22121.5"))).toBe(-1.5);
    expect(tiltFor(entry(0, null, "+.5"))).toBe(0.5);
    expect(tiltStatus(entry(0, 1.5, "0"))).toBe("straight");
    expect(toStraighten([entry(4, null, "2.5"), entry(5, 3, "")])).toEqual([{ page: 4, degrees: 2.5 }]);
  });
  it("leaves a page whose angle the user cleared", () => {
    expect(tiltStatus(entry(0, 1.5, ""))).toBe("none");
    expect(tiltStatus(entry(0, null, " "))).toBe("unclear");
  });
  it("does not accept text that is not an angle, or an angle that is too large", () => {
    for (const typed of ["x", "1.2.3", "1e1", "46", "-45.01", "--1", "."]) expect(tiltFor(entry(0, 1, typed)), typed).toBe("incorrect");
    expect(tiltFor(entry(0, 1, "45"))).toBe(45);
    expect(toStraighten([entry(0, 1, "x")])).toEqual([]);
  });
});

describe("straightening", () => {
  it("makes an image of a page level without a change to the image", () => {
    const bytes = scan(3.1, -2.3);
    const engine = opened(bytes);
    const tilts = [0, 1].map((page) => ({ page, degrees: engine.measureTilt(page)!.degrees }));
    const info = engine.straightenPages(tilts);
    expect(info.history.ids).toHaveLength(1);
    expect(info.pages.map((p) => [p.width, p.height])).toEqual([[612, 792], [612, 792]]);
    // A second run finds the pages straight.
    for (const page of [0, 1]) expect(Math.abs(engine.measureTilt(page)!.degrees), `page ${page + 1}`).toBeLessThan(0.1);
    const saved = engine.save().bytes!;
    validatePdf(saved);
    const [before, after] = [imageStreams(bytes), imageStreams(saved)];
    expect(before.size).toBe(2);
    expect([...after.values()].sort()).toEqual([...before.values()].sort());

    engine.undo();
    expect(engine.measureTilt(0)!.degrees).toBeCloseTo(tilts[0].degrees, 1);
    expect(engine.measureTilt(1)!.degrees).toBeCloseTo(tilts[1].degrees, 1);
  });

  it("turns the text of the page with the image", () => {
    const engine = opened(makePdf([tilted(lines(), 4)]));
    const slopes = () => engine.getTextLines(0).map((line) => line.angle);
    expect(slopes()[0]).toBeCloseTo(4, 1);
    engine.straightenPages([{ page: 0, degrees: 4 }]);
    for (const slope of slopes()) expect(Math.abs(slope)).toBeLessThan(0.01);
  });

  it("straightens a page that is shown rotated", () => {
    // Content made for a sheet shown a quarter clockwise: upright after the rotation, and tilted by 5 degrees.
    const upright = Array.from({ length: 26 }, (_, i) => `BT /F1 11 Tf 72 ${540 - i * 17} Td (${WORDS.slice(i % 9, 70 + (i % 30))}) Tj ET\n`).join("");
    const content = tilted(`q 0 1 -1 0 612 0 cm\n${upright}Q\n`, 5);
    for (const rotate of [90, 270] as const) {
      const made = rotate === 90 ? content : tilted(`q 0 -1 1 0 0 792 cm\n${upright}Q\n`, 5);
      const engine = opened(imagePdfRotated(makePdf([made]), rotate));
      const tilt = engine.measureTilt(0)!;
      expect(tilt.degrees, `rotated ${rotate}`).toBeCloseTo(5, 0);
      engine.straightenPages([{ page: 0, degrees: tilt.degrees }]);
      expect(Math.abs(engine.measureTilt(0)!.degrees), `rotated ${rotate}`).toBeLessThan(0.1);
    }
  });

  it("straightens a cropped page about the middle of what is visible", () => {
    const bytes = makePdf([tilted(lines(), 3, [331, 421])], (_doc, page) => page.put("CropBox", [50, 50, 612, 792]));
    const engine = opened(bytes);
    expect(engine.measureTilt(0)!.degrees).toBeCloseTo(3, 0);
    engine.straightenPages([{ page: 0, degrees: 3 }]);
    expect(Math.abs(engine.measureTilt(0)!.degrees)).toBeLessThan(0.1);
    // The first line is where it was made, before the tilt.
    expect(engine.getTextLines(0)[0].bounds[0]).toBeCloseTo(72 - 50, 0);
  });

  it("turns comments with the page", () => {
    const bytes = makePdf([""], (doc) => {
      const page = doc.loadPage(0);
      for (let i = 0; i < 24; i++) {
        const line = page.createAnnotation("Line");
        line.setLine([106, 150 + i * 20], [506, 150 + i * 20]);
        line.setColor([0, 0, 0]);
        line.setBorderWidth(2);
        line.update();
      }
      const link = doc.newDictionary();
      link.put("Type", doc.newName("Annot"));
      link.put("Subtype", doc.newName("Link"));
      link.put("Rect", [406, 386, 506, 406]);
      page.getObject().get("Annots").push(doc.addObject(link));
    });
    const engine = opened(bytes);
    const seen = (): GrayImage => {
      const { width, height, pixels } = engine.renderPage(0, 100 / 72);
      const rgba = new Uint8Array(pixels!);
      return { width, height, pixels: Uint8Array.from({ length: width * height }, (_, i) => rgba[i * 4 + 1]) };
    };
    expect(Math.abs(measureTilt(seen())!.degrees)).toBeLessThan(0.1);
    engine.straightenPages([{ page: 0, degrees: 5 }]);
    // The lines were level: after a turn against a tilt of 5 degrees they show a tilt of -5.
    expect(measureTilt(seen())!.degrees).toBeCloseTo(-5, 0);

    const saved = mupdf.Document.openDocument(engine.save().bytes!, "application/pdf") as InstanceType<typeof mupdf.PDFDocument>;
    const annots = saved.findPage(0).get("Annots");
    const numbersOf = (o: InstanceType<typeof mupdf.PDFObject>) => Array.from({ length: o.length }, (_, i) => o.get(i).asNumber());
    // A line from (106, y) to (506, y): its ends turn about (306, 396).
    const y = 792 - 150;
    const [cos, sin] = [Math.cos((5 * Math.PI) / 180), Math.sin((5 * Math.PI) / 180)];
    const turn = (px: number, py: number) => [306 + (px - 306) * cos - (py - 396) * sin, 396 + (px - 306) * sin + (py - 396) * cos];
    const ends = numbersOf(annots.get(0).get("L"));
    [...turn(106, y), ...turn(506, y)].forEach((v, i) => expect(ends[i]).toBeCloseTo(v, 2));
    const rect = numbersOf(annots.get(0).get("Rect"));
    expect((rect[0] + rect[2]) / 2).toBeCloseTo(turn(306, y)[0], 0);
    expect((rect[1] + rect[3]) / 2).toBeCloseTo(turn(306, y)[1], 0);
    // A link has no appearance: its rectangle keeps its size and its center follows.
    const link = numbersOf(annots.get(24).get("Rect"));
    expect([link[2] - link[0], link[3] - link[1]].map((v) => +v.toFixed(2))).toEqual([100, 20]);
    expect((link[0] + link[2]) / 2).toBeCloseTo(turn(456, 396)[0], 2);
    expect((link[1] + link[3]) / 2).toBeCloseTo(turn(456, 396)[1], 2);

    engine.undo();
    expect(Math.abs(measureTilt(seen())!.degrees)).toBeLessThan(0.1);
  });

  it("refuses a list that names a page two times, or an angle that is too large", () => {
    const engine = opened(makePdf([lines(), lines()]));
    expect(() => engine.straightenPages([])).toThrow("No pages");
    expect(() => engine.straightenPages([{ page: 0, degrees: 1 }, { page: 0, degrees: 2 }])).toThrow("each page one time");
    expect(() => engine.straightenPages([{ page: 2, degrees: 1 }])).toThrow("out of range");
    expect(() => engine.straightenPages([{ page: 0, degrees: 50 }])).toThrow("from -45 to 45");
    expect(() => engine.straightenPages([{ page: 0, degrees: NaN }])).toThrow("from -45 to 45");
    // Nothing of these is in the history.
    expect(engine.straightenPages([{ page: 1, degrees: -1 }]).history.ids).toHaveLength(1);
  });

  it("holds a protected document to its protection, as for a rotation", () => {
    const owner = opened(makePdf([tilted(lines(), 2)]));
    owner.setSecurity({ permissionsPassword: "owner", permissions: { ...ALL_PERMISSIONS, edit: false, assemble: false }, method: "aes-128" });
    const reader = opened(owner.save().bytes!);
    expect(reader.measureTilt(0)!.degrees).toBeCloseTo(2, 0);
    expect(() => reader.straightenPages([{ page: 0, degrees: 2 }])).toThrow(/has protection.*change its pages/);
  });
});

/** An image of the first page as its sheet lies, on a sheet that is shown rotated. */
function imagePdfRotated(source: Uint8Array, rotate: 90 | 270): Uint8Array {
  const from = mupdf.Document.openDocument(source, "application/pdf");
  const doc = new mupdf.PDFDocument();
  const pixmap = from.loadPage(0).toPixmap(mupdf.Matrix.scale(200 / 72, 200 / 72), mupdf.ColorSpace.DeviceGray, false, false);
  const resources = doc.newDictionary();
  const images = doc.newDictionary();
  images.put("Im", doc.addImage(new mupdf.Image(pixmap)));
  resources.put("XObject", images);
  doc.insertPage(-1, doc.addPage([0, 0, 612, 792], rotate, resources, "q 612 0 0 792 0 0 cm /Im Do Q"));
  return doc.saveToBuffer("compress").asUint8Array().slice();
}
