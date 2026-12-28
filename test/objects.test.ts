/// The pictures and drawings of a page's own content: where they are listed,
/// and that moving, deleting, replacing, cropping and reordering one of them
/// changes that one and nothing else.
import { afterAll, describe, expect, it } from "vitest";
import type { Matrix } from "../src/engine/edit-types";
import {
  addImage,
  bringToFront,
  cropImage,
  deleteObject,
  objectPicture,
  pageObjects,
  replaceImage,
  sendToBack,
  transformObject,
  useMupdf,
} from "../src/engine/objects";
import * as stamping from "../src/engine/stamping";
import type { Rect } from "../src/engine/types";
import { fixture, matchesGolden, mupdf, qpdfAvailable, validatePdf } from "./helpers";

useMupdf(mupdf);
stamping.useMupdf(mupdf);

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Rgb = [number, number, number];

const RED: Rgb = [255, 0, 0];
const GREEN: Rgb = [0, 255, 0];
const BLUE: Rgb = [0, 0, 255];
const YELLOW: Rgb = [255, 255, 0];
const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];

/** A 40 by 40 picture in four colours: red top-left, green top-right, blue bottom-left, yellow bottom-right. */
function quarters(alpha: number | null = null) {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 40], alpha !== null);
  const pixels = pixmap.getPixels();
  const n = alpha === null ? 3 : 4;
  for (let y = 0; y < 40; y++) {
    for (let x = 0; x < 40; x++) {
      const color = y < 20 ? (x < 20 ? RED : GREEN) : x < 20 ? BLUE : YELLOW;
      const a = alpha ?? 255;
      // Pixmaps hold colour multiplied by alpha.
      pixels.set([...color.map((c) => Math.round((c * a) / 255)), a].slice(0, n), (y * 40 + x) * n);
    }
  }
  return pixmap;
}
/** One colour all over, as PNG or JPEG bytes. */
function plain(color: Rgb, type: "png" | "jpeg" = "png", alpha: number | null = null): Uint8Array {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 16, 16], alpha !== null);
  const pixels = pixmap.getPixels();
  const n = alpha === null ? 3 : 4;
  const a = alpha ?? 255;
  for (let k = 0; k < 256; k++) pixels.set([...color.map((c) => Math.round((c * a) / 255)), a].slice(0, n), k * n);
  return (type === "png" ? pixmap.asPNG() : pixmap.asJPEG(95, false)).slice();
}

const bytesOf = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));

interface PageSetup {
  media?: [number, number, number, number];
  crop?: [number, number, number, number];
  rotate?: number;
  /** One stream, or several. */
  content: string[];
}

/** A document whose pages share one resource dictionary: a font, the picture /Im and the form /Fm. */
function build(pages: PageSetup[]): Doc {
  const d = new mupdf.PDFDocument();
  const font = d.addObject({ Type: d.newName("Font"), Subtype: d.newName("Type1"), BaseFont: d.newName("Helvetica") });
  const image = d.addImage(new mupdf.Image(quarters()));
  // The form draws a green box, 50 by 20, and a black one inside it.
  const form = d.addStream("0 1 0 rg 0 0 50 20 re f 0 g 10 5 10 10 re f", {
    Type: d.newName("XObject"), Subtype: d.newName("Form"), BBox: [0, 0, 50, 20], Matrix: [2, 0, 0, 2, 10, 10],
  });
  const resources = d.addObject({ Font: { F1: font }, XObject: { Im: image, Fm: form } });
  for (const setup of pages) {
    const page = d.addPage(setup.media ?? [0, 0, 612, 792], (setup.rotate ?? 0) as 0, resources, "");
    const streams = setup.content.map((text) => d.addStream(bytesOf(text), {}));
    page.put("Contents", streams.length === 1 ? streams[0] : streams);
    if (setup.crop) page.put("CropBox", setup.crop);
    d.insertPage(-1, page);
  }
  return d;
}
const one = (...content: string[]) => build([{ content }]);

const open = (bytes: Uint8Array) => new mupdf.PDFDocument(bytes);
const saved = (d: Doc) => d.saveToBuffer("").asUint8Array().slice();
/** Every edited file must be a sound PDF. */
const check = (d: Doc) => validatePdf(saved(d));

interface Picture {
  width: number;
  height: number;
  pixels: ArrayBuffer;
}

/** The page as drawn from a saved copy of the document, one pixel to the point unless scaled. */
function render(d: Doc, index = 0, scale = 1): Picture {
  const copy = open(saved(d));
  const page = copy.loadPage(index);
  const pixmap = page.toPixmap([scale, 0, 0, scale, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true);
  const [width, height] = [pixmap.getWidth(), pixmap.getHeight()];
  const from = pixmap.getPixels();
  const stride = pixmap.getStride();
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      rgba.set(from.subarray(y * stride + x * 3, y * stride + x * 3 + 3), (y * width + x) * 4);
      rgba[(y * width + x) * 4 + 3] = 255;
    }
  }
  pixmap.destroy();
  page.destroy();
  copy.destroy();
  return { width, height, pixels: rgba.buffer };
}

/** The colour at a point of page space. */
function at(picture: Picture, x: number, y: number): Rgb {
  const data = new Uint8Array(picture.pixels);
  const k = (Math.floor(y) * picture.width + Math.floor(x)) * 4;
  return [data[k], data[k + 1], data[k + 2]];
}
const like = (got: Rgb, want: Rgb, slack = 40) => got.every((c, i) => Math.abs(c - want[i]) <= slack);
function expectColor(picture: Picture, x: number, y: number, want: Rgb, slack = 40) {
  const got = at(picture, x, y);
  expect(like(got, want, slack), "at " + x + "," + y + ": " + got + " is not " + want).toBe(true);
}

/** How many pixels differ outside the given page-space rectangles (each widened by 2 points). */
function changedOutside(a: Picture, b: Picture, rects: Rect[]): number {
  expect([a.width, a.height]).toEqual([b.width, b.height]);
  const [pa, pb] = [new Uint8Array(a.pixels), new Uint8Array(b.pixels)];
  let changed = 0;
  for (let y = 0; y < a.height; y++) {
    for (let x = 0; x < a.width; x++) {
      if (rects.some((r) => x >= r[0] - 2 && x < r[2] + 2 && y >= r[1] - 2 && y < r[3] + 2)) continue;
      const k = (y * a.width + x) * 4;
      if (pa[k] !== pb[k] || pa[k + 1] !== pb[k + 1] || pa[k + 2] !== pb[k + 2]) changed++;
    }
  }
  return changed;
}
const identical = (a: Picture, b: Picture) => changedOutside(a, b, []) === 0;

/** That a listed box is where the thing is drawn: the colour just inside each edge, white just outside. */
function expectBoxDrawn(picture: Picture, bounds: Rect, inside: (x: number, y: number) => void) {
  const [l, t, r, b] = bounds;
  const [mx, my] = [(l + r) / 2, (t + b) / 2];
  for (const [x, y] of [[l + 3, my], [r - 3, my], [mx, t + 3], [mx, b - 3]]) inside(x, y);
  for (const [x, y] of [[l - 3, my], [r + 3, my], [mx, t - 3], [mx, b + 3]]) expectColor(picture, x, y, WHITE);
}

const contentsOf = (d: Doc, index = 0) => {
  const contents = d.findPage(index).get("Contents");
  const list = contents.isArray() ? Array.from({ length: contents.length }, (_, i) => contents.get(i)) : [contents];
  return list.map((s) => s.readStream().asString());
};
const move = (dx: number, dy: number): Matrix => [1, 0, 0, 1, dx, dy];
const close = (got: number[], want: number[], digits = 2) => got.forEach((v, i) => expect(v, got + " against " + want).toBeCloseTo(want[i], digits));

const PICTURE = "q 100 0 0 50 72 600 cm /Im Do Q\n";

/** What the tests measured, printed once at the end. */
const notes: string[] = [];
afterAll(() => console.log(notes.join("\n")));

it("has qpdf to check the files with", () => expect(qpdfAvailable()).toBe(true));

describe("listing", () => {
  it("gives pictures, drawings and groups their places, and leaves out text and clipping", () => {
    const inline = "q 30 0 0 30 500 500 cm BI /W 2 /H 2 /CS /RGB /BPC 8 ID \xff\x00\x00\x00\xff\x00\x00\x00\xff\xff\xff\x00 EI Q\n";
    const d = one(
      PICTURE +
        "BT /F1 14 Tf 72 400 Td (Body: q 1 0 0 rg \\(Do\\) \\) re f) Tj ET\n" +
        "% a comment with /Im Do and re f in it\n" +
        "1 0 0 rg 300 300 100 50 re f\n" +
        "q 1 0 0 1 100 100 cm 0 0 m 0 100 100 100 100 0 c S Q\n" +
        "q 1 0 0 1 400 100 cm /Fm Do Q\n" +
        "q 0 0 50 50 re W n Q\n" +
        "/Span <</ActualText (re f) /Lang <6566>>> BDC EMC\n" +
        "q 2 0 0 2 0 0 cm q 1 0 0 1 10 10 cm 0 0 5 5 re f Q Q\n" +
        inline,
    );
    const got = pageObjects(d, 0);
    expect(got.map((o) => o.kind)).toEqual(["image", "path", "path", "group", "path", "image"]);
    expect(got.map((o) => o.id)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(got.every((o) => o.editable)).toBe(true);
    expect(new Set(got.map((o) => o.key)).size).toBe(6);

    close(got[0].bounds, [72, 142, 172, 192]);
    close(got[0].quad, [72, 142, 172, 142, 72, 192, 172, 192]);
    expect(got[0].pixels).toEqual({ width: 40, height: 40 });
    close(got[1].bounds, [300, 442, 400, 492]);
    // The curve reaches three quarters of the way to its control points; half the line's width is added.
    close(got[2].bounds, [99.5, 792 - 175.5, 200.5, 792 - 99.5]);
    // The form's BBox through its Matrix and the matrix in effect.
    close(got[3].bounds, [410, 642, 510, 682]);
    expect(got[3].pixels).toBeUndefined();
    close(got[4].bounds, [20, 762, 30, 772]);
    close(got[5].bounds, [500, 262, 530, 292]);
    expect(got[5].pixels).toEqual({ width: 2, height: 2 });

    const picture = render(d);
    expectBoxDrawn(picture, got[1].bounds, (x, y) => expectColor(picture, x, y, RED));
    expectBoxDrawn(picture, got[3].bounds, (x, y) => expectColor(picture, x, y, GREEN));
    expectColor(picture, 80, 150, RED);
    expectColor(picture, 164, 184, YELLOW);
  });

  it("joins shapes that touch into one drawing, and keeps apart what is apart or very large", () => {
    const d = one(
      // A page-wide background, then three touching boxes in changing colours, then one far off.
      "0.9 g 0 0 612 792 re f\n" +
        "1 0 0 rg 100 100 50 50 re f 0 0 1 rg 150 100 50 50 re f q 0 1 0 rg 200 100 50 50 re f Q\n" +
        "400 100 50 50 re f\n" +
        // Text between two touching boxes keeps them apart.
        "100 300 50 50 re f BT /F1 10 Tf 0 0 Td (x) Tj ET 150 300 50 50 re f\n",
    );
    const got = pageObjects(d, 0);
    expect(got.map((o) => o.kind)).toEqual(["path", "path", "path", "path", "path"]);
    close(got[0].bounds, [0, 0, 612, 792]);
    close(got[1].bounds, [100, 642, 250, 692]);
    close(got[2].bounds, [400, 642, 450, 692]);
    close(got[3].bounds, [100, 442, 150, 492]);
    close(got[4].bounds, [150, 442, 200, 492]);
  });

  it("takes a q … Q pair holding one thing as that thing, clip and all", () => {
    const d = one("q 100 600 50 50 re W n 1 0 0 rg 80 580 200 200 re f Q\n");
    const got = pageObjects(d, 0);
    expect(got).toHaveLength(1);
    // What shows is what the clip lets through.
    close(got[0].bounds, [100, 142, 150, 192]);
    const before = render(d);
    transformObject(d, 0, got[0], move(200, 0));
    const after = render(d);
    // The clip moved with the box.
    expectColor(after, 325, 167, RED);
    expectColor(after, 125, 167, WHITE);
    expectColor(after, 360, 167, WHITE);
    expectColor(before, 125, 167, RED);
    check(d);
  });

  for (const rotate of [0, 90, 180, 270]) {
    for (const crop of [undefined, [50, 100, 350, 500] as [number, number, number, number]]) {
      it("follows a page turned by " + rotate + (crop ? " with a CropBox away from the corner" : ""), () => {
        const d = build([{ media: [0, 0, 400, 600], rotate, crop, content: ["1 0 0 rg 120 200 60 40 re f\nq 80 0 0 40 200 300 cm /Im Do Q\n"] }]);
        const [box, image] = pageObjects(d, 0);
        const picture = render(d);
        expect([picture.width, picture.height]).toEqual(rotate % 180 ? [crop ? 400 : 600, crop ? 300 : 400] : [crop ? 300 : 400, crop ? 400 : 600]);
        expect(box.bounds[2] - box.bounds[0]).toBeCloseTo(rotate % 180 ? 40 : 60, 2);
        expectBoxDrawn(picture, box.bounds, (x, y) => expectColor(picture, x, y, RED));
        // The picture's own corners, wherever the turn has put them.
        const q = image.quad;
        const toward = (k: number, x: number, y: number): [number, number] => [x + (q[k] - x) * 0.6, y + (q[k + 1] - y) * 0.6];
        const [cx, cy] = [(q[0] + q[6]) / 2, (q[1] + q[7]) / 2];
        expectColor(picture, ...toward(0, cx, cy), RED);
        expectColor(picture, ...toward(2, cx, cy), GREEN);
        expectColor(picture, ...toward(4, cx, cy), BLUE);
        expectColor(picture, ...toward(6, cx, cy), YELLOW);
        expectBoxDrawn(picture, image.bounds, () => {});
        if (rotate === 90 && !crop) close(box.bounds, [200, 120, 240, 180]);
        if (rotate === 0 && crop) close(box.bounds, [70, 260, 130, 300]);

        // Moved right and down as the page is shown, whichever way it is turned.
        const before = render(d);
        transformObject(d, 0, box, move(30, 20));
        const moved = pageObjects(d, 0)[0];
        close(moved.bounds, [box.bounds[0] + 30, box.bounds[1] + 20, box.bounds[2] + 30, box.bounds[3] + 20]);
        const after = render(d);
        expectBoxDrawn(after, moved.bounds, (x, y) => expectColor(after, x, y, RED));
        expect(changedOutside(before, after, [box.bounds, moved.bounds])).toBe(0);
        check(d);
      });
    }
  }

  it("reads content split over several streams as one, and writes one back", () => {
    const d = one("q 100 0 0 50", "72 600 cm /Im", "Do Q 1 0 0 rg 300 300 100", "50 re f\n");
    const whole = one(PICTURE + "1 0 0 rg 300 300 100 50 re f\n");
    const got = pageObjects(d, 0);
    expect(got.map((o) => [o.kind, o.bounds])).toEqual(pageObjects(whole, 0).map((o) => [o.kind, o.bounds]));
    expect(identical(render(d), render(whole))).toBe(true);
    transformObject(d, 0, got[1], move(0, 100));
    expect(d.findPage(0).get("Contents").isStream()).toBe(true);
    transformObject(whole, 0, pageObjects(whole, 0)[1], move(0, 100));
    expect(identical(render(d), render(whole))).toBe(true);
    check(d);
  });

  it("does not list what is drawn inside a form, nor take operators inside strings for drawing", () => {
    const d = one("q 1 0 0 1 400 100 cm /Fm Do Q\n[(re f) -20 <2066> (\\) /Im Do)] pop\nBT /F1 9 Tf (q /Im Do Q) Tj ET\n");
    expect(pageObjects(d, 0).map((o) => o.kind)).toEqual(["group"]);
  });

  it("finds the end of an inline picture whose data holds the letters EI", () => {
    const data = " EI EI Q\nEI /I";
    const d = one("q 40 0 0 40 100 100 cm BI /W 4 /H 1 /CS /RGB /BPC 8 ID " + data.slice(0, 12) + "\nEI Q 1 0 0 rg 300 300 10 10 re f\n");
    const got = pageObjects(d, 0);
    expect(got.map((o) => o.kind)).toEqual(["image", "path"]);
    expect(got[0].pixels).toEqual({ width: 4, height: 1 });
    expect(got.every((o) => o.editable)).toBe(true);
  });

  it("marks everything as not to be changed when the content cannot be read to its end", () => {
    const d = one(PICTURE + "1 0 0 rg 300 300 100 50 re f\n(a string never closed");
    const got = pageObjects(d, 0);
    expect(got).toHaveLength(2);
    expect(got.some((o) => o.editable)).toBe(false);
    expect(() => deleteObject(d, 0, got[0])).toThrow("You cannot change this object separately");
    expect(() => pageObjects(d, 3)).toThrow("There is no page 4");
  });
});

describe("moving and deleting", () => {
  it("moves, scales and turns a picture and leaves the rest as it was", () => {
    const d = one(PICTURE + "1 0 0 rg 300 300 100 50 re f\nBT /F1 14 Tf 72 400 Td (Body of the page) Tj ET\n");
    const before = render(d);
    const [image] = pageObjects(d, 0);
    transformObject(d, 0, image, move(200, 100));
    let now = pageObjects(d, 0)[0];
    close(now.bounds, [272, 242, 372, 292]);
    let after = render(d);
    expect(changedOutside(before, after, [image.bounds, now.bounds])).toBe(0);
    expectColor(after, 280, 250, RED);
    expectColor(after, 100, 160, WHITE);
    check(d);

    // Twice the size about its top-left corner, then a quarter turn about it.
    const [x, y] = [now.bounds[0], now.bounds[1]];
    transformObject(d, 0, now, [2, 0, 0, 2, -x, -y]);
    now = pageObjects(d, 0)[0];
    close(now.bounds, [272, 242, 472, 342]);
    transformObject(d, 0, now, [0, 1, -1, 0, x + y, y - x]);
    now = pageObjects(d, 0)[0];
    close(now.bounds, [172, 242, 272, 442]);
    // Its upper-left corner is now at the upper right.
    close(now.quad.slice(0, 2), [272, 242]);
    after = render(d);
    expectColor(after, 260, 260, RED);
    expectColor(after, 260, 420, GREEN);
    expectColor(after, 185, 260, BLUE);
    expect(changedOutside(before, after, [image.bounds, now.bounds])).toBe(0);
    // Moving again changes the matrix it has; it is not wrapped a second and third time.
    expect(contentsOf(d)[0].match(/\bcm\b/g)).toHaveLength(1);
    expect(matchesGolden("objects-picture-turned", render(d, 0, 0.5))).toBe(true);
    check(d);
  });

  it("keeps for later content the state set inside a drawing that is moved or deleted", () => {
    // The third box is painted in the blue, and at the shift, set between the first two.
    const content = "1 0 0 rg 100 100 50 50 re f 0 0 1 rg 1 0 0 1 0 10 cm 6 w 150 100 50 50 re f\n300 100 50 50 re f 300 300 m 400 300 l S\n";
    const d = one(content);
    const before = render(d);
    const [drawing, later, line] = pageObjects(d, 0);
    close(drawing.bounds, [100, 632, 200, 692]);
    close(later.bounds, [300, 632, 350, 682]);
    // The line is six wide, as set inside the drawing.
    close(line.bounds, [297, 479, 403, 485]);
    transformObject(d, 0, drawing, move(0, -200));
    let after = render(d);
    expectColor(after, 125, 465, RED);
    expectColor(after, 175, 455, BLUE);
    expectColor(after, 125, 665, WHITE);
    expectColor(after, 325, 657, BLUE);
    expect(changedOutside(before, after, [drawing.bounds, [100, 432, 200, 492]])).toBe(0);
    expect(pageObjects(d, 0)[1].bounds).toEqual(later.bounds);
    check(d);

    const e = one(content);
    deleteObject(e, 0, pageObjects(e, 0)[0]);
    after = render(e);
    expectColor(after, 125, 665, WHITE);
    expectColor(after, 175, 655, WHITE);
    expect(changedOutside(before, after, [drawing.bounds])).toBe(0);
    const left = pageObjects(e, 0);
    expect(left.map((o) => o.bounds)).toEqual([later.bounds, line.bounds]);
    check(e);
  });

  it("deletes a picture, a group and an inline picture", () => {
    const d = one(PICTURE + "q 1 0 0 1 400 100 cm /Fm Do Q\nq 30 0 0 30 500 500 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \x00 EI Q\n0 0 1 rg 300 300 100 50 re f\n");
    const before = render(d);
    const listed = pageObjects(d, 0);
    expect(listed.map((o) => o.kind)).toEqual(["image", "group", "image", "path"]);
    expectColor(before, 515, 277, BLACK);
    deleteObject(d, 0, listed[2]);
    deleteObject(d, 0, pageObjects(d, 0)[1]);
    deleteObject(d, 0, pageObjects(d, 0)[0]);
    const after = render(d);
    expect(pageObjects(d, 0).map((o) => o.kind)).toEqual(["path"]);
    for (const o of listed.slice(0, 3)) expectColor(after, (o.bounds[0] + o.bounds[2]) / 2, (o.bounds[1] + o.bounds[3]) / 2, WHITE);
    expect(changedOutside(before, after, listed.slice(0, 3).map((o) => o.bounds))).toBe(0);
    expect(contentsOf(d)[0]).not.toContain("Do");
    check(d);
  });

  it("moves a group", () => {
    const d = one("q 1 0 0 1 400 100 cm /Fm Do Q\n" + PICTURE);
    const before = render(d);
    const [group] = pageObjects(d, 0);
    transformObject(d, 0, group, move(-300, -300));
    const now = pageObjects(d, 0)[0];
    close(now.bounds, [110, 342, 210, 382]);
    const after = render(d);
    expectBoxDrawn(after, now.bounds, (x, y) => expectColor(after, x, y, GREEN));
    expect(changedOutside(before, after, [group.bounds, now.bounds])).toBe(0);
    check(d);
  });

  it("refuses an object listed before the page changed, and a matrix that flattens", () => {
    const d = one(PICTURE + "1 0 0 rg 300 300 100 50 re f\n");
    const [image, box] = pageObjects(d, 0);
    expect(() => transformObject(d, 0, box, [1, 0, 2, 0, 0, 0])).toThrow("size of the object to zero");
    transformObject(d, 0, image, move(10, 10));
    const stale = "The page changed. Select the object again.";
    expect(() => transformObject(d, 0, image, move(10, 10))).toThrow(stale);
    expect(() => deleteObject(d, 0, image)).toThrow(stale);
    expect(() => replaceImage(d, 0, image, plain(BLUE))).toThrow(stale);
    expect(() => cropImage(d, 0, image, { left: 0.1, top: 0, right: 0, bottom: 0 })).toThrow(stale);
    expect(() => objectPicture(d, 0, image)).toThrow(stale);
    expect(() => bringToFront(d, 0, image)).toThrow(stale);
    // The box is where it was in the content (the picture's matrix was changed in place), so it is still the box.
    expect(pageObjects(d, 0)[1].key).toBe(box.key);
    expect(() => deleteObject(d, 0, { ...box, id: 7 })).toThrow(stale);
    expect(() => deleteObject(d, 0, { ...box, id: 0 })).toThrow(stale);
    // With the picture gone it is not the second object any more.
    deleteObject(d, 0, pageObjects(d, 0)[0]);
    expect(() => deleteObject(d, 0, box)).toThrow(stale);
    deleteObject(d, 0, pageObjects(d, 0)[0]);
    expect(pageObjects(d, 0)).toHaveLength(0);
  });

  it("gives the same picture after an incremental save, and undoes cleanly", () => {
    const d = open(saved(one(PICTURE + "1 0 0 rg 300 300 100 50 re f\n")));
    d.enableJournal();
    const before = render(d);
    d.beginOperation("Move");
    transformObject(d, 0, pageObjects(d, 0)[0], move(120, 80));
    d.endOperation();
    // Saved before anything else writes the document out: a full save makes MuPDF count the change as saved.
    const bytes = d.saveToBuffer("incremental").asUint8Array().slice();
    validatePdf(bytes);
    const edited = render(d);
    expect(identical(before, edited)).toBe(false);
    expect(identical(render(open(bytes)), edited)).toBe(true);
  });

  it("is one step to undo and redo", () => {
    const d = open(saved(one(PICTURE + "1 0 0 rg 300 300 100 50 re f\n")));
    const before = render(d);
    const content = contentsOf(d);
    d.enableJournal();
    d.beginOperation("Move");
    transformObject(d, 0, pageObjects(d, 0)[0], move(120, 80));
    d.endOperation();
    const changed = contentsOf(d);
    expect(changed).not.toEqual(content);
    d.undo();
    expect(contentsOf(d)).toEqual(content);
    expect(pageObjects(d, 0)[0].bounds).toEqual([72, 142, 172, 192]);
    d.redo();
    expect(contentsOf(d)).toEqual(changed);
    expect(pageObjects(d, 0)[0].bounds).toEqual([192, 222, 292, 272]);
    d.undo();
    expect(identical(render(d), before)).toBe(true);
  });
});

describe("pictures", () => {
  it("replaces one drawing of a picture, with its transparency, and no other", () => {
    const content = "0 0 1 rg 60 590 130 70 re f\n" + PICTURE;
    const d = build([{ content: [content] }, { content: [PICTURE] }]);
    const second = render(d, 1);
    const before = render(d);
    const image = pageObjects(d, 0)[1];
    // Half-clear red over the blue box.
    replaceImage(d, 0, image, plain(RED, "png", 128));
    const now = pageObjects(d, 0)[1];
    expect(now.bounds).toEqual(image.bounds);
    expect(now.quad).toEqual(image.quad);
    expect(now.pixels).toEqual({ width: 16, height: 16 });
    const after = render(d);
    expectColor(after, 122, 167, [128, 0, 127], 12);
    expectColor(after, 65, 167, BLUE);
    expect(changedOutside(before, after, [image.bounds])).toBe(0);
    expect(identical(render(d, 1), second)).toBe(true);
    expect(pageObjects(d, 1)[0].pixels).toEqual({ width: 40, height: 40 });
    check(d);

    replaceImage(d, 0, now, plain(GREEN, "jpeg"));
    expectColor(render(d), 122, 167, GREEN);
    expect(() => replaceImage(d, 0, pageObjects(d, 0)[1], bytesOf("GIF89a"))).toThrow("PNG or JPEG");
    expect(() => replaceImage(d, 0, pageObjects(d, 0)[0], plain(RED))).toThrow("not an image");
    check(d);
  });

  it("replaces an inline picture", () => {
    const d = one("q 30 0 0 30 500 500 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \x00 EI Q\n");
    replaceImage(d, 0, pageObjects(d, 0)[0], plain(RED));
    const picture = render(d);
    expectBoxDrawn(picture, [500, 262, 530, 292], (x, y) => expectColor(picture, x, y, RED));
    expect(contentsOf(d)[0]).not.toContain("BI");
    check(d);
  });

  it("crops a picture where it stands, by the edges as the page shows them", () => {
    const d = one(PICTURE + "1 0 0 rg 300 300 100 50 re f\n");
    const before = render(d);
    const [image] = pageObjects(d, 0);
    cropImage(d, 0, image, { left: 0.25, top: 0.5, right: 0, bottom: 0.1 });
    let now = pageObjects(d, 0)[0];
    close(now.bounds, [97, 167, 172, 187]);
    // The picture itself is where it was.
    expect(now.quad).toEqual(image.quad);
    let after = render(d);
    expectColor(after, 85, 180, WHITE);
    expectColor(after, 110, 155, WHITE);
    expectColor(after, 110, 190, WHITE);
    expectColor(after, 110, 180, BLUE);
    expectColor(after, 160, 180, YELLOW);
    expect(changedOutside(before, after, [image.bounds])).toBe(0);
    expect(changedOutside(before, after, [[72, 142, 97, 192], [72, 142, 172, 167], [72, 187, 172, 192]])).toBe(0);
    expect(matchesGolden("objects-picture-cropped", render(d, 0, 0.5))).toBe(true);
    check(d);

    // Moved, the crop goes along.
    transformObject(d, 0, now, move(100, 0));
    now = pageObjects(d, 0)[0];
    close(now.bounds, [197, 167, 272, 187]);
    after = render(d);
    expectColor(after, 185, 180, WHITE);
    expectColor(after, 210, 180, BLUE);

    // A new crop takes the place of the old one, measured on the whole picture.
    cropImage(d, 0, now, { left: 0, top: 0, right: 0.5, bottom: 0 });
    now = pageObjects(d, 0)[0];
    close(now.bounds, [172, 142, 222, 192]);
    expect(contentsOf(d)[0].match(/\bW\b/g)).toHaveLength(1);
    cropImage(d, 0, now, { left: 0, top: 0, right: 0, bottom: 0 });
    now = pageObjects(d, 0)[0];
    close(now.bounds, [172, 142, 272, 192]);
    expect(contentsOf(d)[0]).not.toMatch(/\bW\b/);
    expectColor(render(d), 260, 150, GREEN);
    check(d);

    expect(() => cropImage(d, 0, now, { left: 0.6, top: 0, right: 0.4, bottom: 0 })).toThrow("removes the full image");
    expect(() => cropImage(d, 0, now, { left: -0.1, top: 0, right: 0, bottom: 0 })).toThrow("from 0 to less than 1");
    expect(() => cropImage(d, 0, pageObjects(d, 0)[1], { left: 0.1, top: 0, right: 0, bottom: 0 })).toThrow("not an image");
  });

  it("crops by the page's edges a picture placed a quarter turn round", () => {
    // Turned so that the picture's top (red, green) is at the left of the page: red below, green above.
    const d = one("q 0 100 -50 0 250 500 cm /Im Do Q\n");
    const [image] = pageObjects(d, 0);
    close(image.bounds, [200, 192, 250, 292]);
    const before = render(d);
    expectColor(before, 210, 280, RED);
    expectColor(before, 210, 205, GREEN);
    expectColor(before, 240, 280, BLUE);
    expectColor(before, 240, 205, YELLOW);
    cropImage(d, 0, image, { left: 0.2, top: 0.3, right: 0, bottom: 0 });
    const now = pageObjects(d, 0)[0];
    close(now.bounds, [210, 222, 250, 292]);
    const after = render(d);
    expectBoxDrawn(after, now.bounds, () => {});
    expectColor(after, 205, 280, WHITE);
    expectColor(after, 240, 205, WHITE);
    expectColor(after, 215, 280, RED);
    expectColor(after, 215, 228, GREEN);
    expectColor(after, 240, 228, YELLOW);
    check(d);
  });

  it("crops by the edges as shown on a page turned a quarter", () => {
    const d = build([{ media: [0, 0, 400, 600], rotate: 90, content: ["q 80 0 0 40 200 300 cm /Im Do Q\n"] }]);
    const [image] = pageObjects(d, 0);
    // On the page as shown the picture is 40 wide and 80 tall.
    close(image.bounds, [300, 200, 340, 280]);
    const before = render(d);
    cropImage(d, 0, image, { left: 0.25, top: 0.1, right: 0, bottom: 0.5 });
    const now = pageObjects(d, 0)[0];
    close(now.bounds, [310, 208, 340, 240]);
    const after = render(d);
    expectBoxDrawn(after, now.bounds, () => {});
    for (const [x, y] of [[305, 230], [320, 204], [320, 250]]) {
      expect(like(at(before, x, y), WHITE)).toBe(false);
      expectColor(after, x, y, WHITE);
    }
    for (const [x, y] of [[315, 212], [335, 236]]) expect(at(after, x, y)).toEqual(at(before, x, y));
    expect(changedOutside(before, after, [image.bounds])).toBe(0);
    check(d);
  });

  it("refuses to crop a tilted picture", () => {
    const d = one("q 70 70 -35 35 300 300 cm /Im Do Q\n");
    expect(() => cropImage(d, 0, pageObjects(d, 0)[0], { left: 0.1, top: 0, right: 0, bottom: 0 })).toThrow("cannot crop a tilted image");
  });

  for (const rotate of [0, 90]) {
    it("adds a picture over the content of a page turned by " + rotate, () => {
      // Content that leaves a q open, a clip, a colour and a matrix behind it.
      const d = build([{ media: [0, 0, 400, 600], crop: [50, 100, 350, 500], rotate, content: ["0 0 1 rg 0 0 400 300 re f q 0.5 0 0 0.5 0 0 cm 0 0 100 100 re W n 1 0 0 rg\n"] }]);
      const before = render(d);
      const bounds: Rect = [100, 150, 220, 210];
      addImage(d, 0, quarters().asPNG().slice(), bounds);
      const listed = pageObjects(d, 0);
      const added = listed[listed.length - 1];
      expect(added.kind).toBe("image");
      expect(added.editable).toBe(true);
      close(added.bounds, bounds);
      close(added.quad, [100, 150, 220, 150, 100, 210, 220, 210]);
      const after = render(d);
      // Upright as the page is shown.
      expectColor(after, 110, 160, RED);
      expectColor(after, 210, 160, GREEN);
      expectColor(after, 110, 200, BLUE);
      expectColor(after, 210, 200, YELLOW);
      expect(changedOutside(before, after, [bounds])).toBe(0);
      check(d);
      // And a second one, on what is now settled content.
      addImage(d, 0, plain(GREEN, "jpeg"), [10, 10, 30, 30]);
      expectColor(render(d), 20, 20, GREEN);
      expect(pageObjects(d, 0).filter((o) => o.kind === "image")).toHaveLength(2);
      check(d);
    });
  }

  it("adds a picture to a page with no content, and refuses what is no picture", () => {
    const d = new mupdf.PDFDocument();
    d.insertPage(-1, d.addPage([0, 0, 200, 200], 0, {}, ""));
    d.findPage(0).delete("Contents");
    expect(pageObjects(d, 0)).toEqual([]);
    expect(() => addImage(d, 0, bytesOf("nothing"), [10, 10, 30, 30])).toThrow("PNG or JPEG");
    expect(() => addImage(d, 0, plain(RED), [10, 10, 10, 30])).toThrow("a width and a height");
    addImage(d, 0, plain(RED), [10, 10, 30, 30]);
    const picture = render(d);
    expectBoxDrawn(picture, [10, 10, 30, 30], (x, y) => expectColor(picture, x, y, RED));
    check(d);
  });

  it("gives a picture's pixels as a PNG", () => {
    const d = one("q 0 100 -50 0 250 500 cm /Im Do Q\nq 30 0 0 30 500 500 cm BI /W 2 /H 2 /CS /RGB /BPC 8 ID \xff\x00\x00\x00\xff\x00\x00\x00\xff\xff\xff\x00 EI Q\n1 0 0 rg 0 0 9 9 re f\n");
    const [image, inline, box] = pageObjects(d, 0);
    const pixelsOf = (png: Uint8Array) => {
      const pixmap = new mupdf.Image(png).toPixmap();
      return { width: pixmap.getWidth(), height: pixmap.getHeight(), n: pixmap.getNumberOfComponents(), data: Array.from(pixmap.getPixels()) };
    };
    const whole = pixelsOf(objectPicture(d, 0, image));
    expect([whole.width, whole.height, whole.n]).toEqual([40, 40, 3]);
    expect(whole.data).toEqual(Array.from(quarters().getPixels()));
    const small = pixelsOf(objectPicture(d, 0, inline));
    expect([small.width, small.height]).toEqual([2, 2]);
    expect(small.data.slice(0, 12)).toEqual([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]);
    expect(() => objectPicture(d, 0, box)).toThrow("not an image");

    // With transparency: what was put in comes out.
    replaceImage(d, 0, image, quarters(128).asPNG().slice());
    const clear = pixelsOf(objectPicture(d, 0, pageObjects(d, 0)[0]));
    expect([clear.width, clear.height, clear.n]).toEqual([40, 40, 4]);
    expect(clear.data).toEqual(Array.from(quarters(128).getPixels()));
  });
});

describe("drawing order", () => {
  it("brings an object to the front and sends it to the back, drawn as it was", () => {
    // A blue box, then the picture over a corner of it (its red quarter), then a green line in a width and colour set at the end.
    const content = "0 0 1 rg 100 600 100 100 re f\nq 100 0 0 100 150 550 cm /Im Do Q\n0 1 0 RG 8 w 400 600 m 500 600 l S\n";
    const d = one(content);
    const before = render(d);
    expectColor(before, 175, 792 - 625, RED);
    const [red, blue, line] = pageObjects(d, 0);
    bringToFront(d, 0, red);
    let after = render(d);
    expectColor(after, 175, 792 - 625, BLUE);
    expectColor(after, 225, 792 - 575, YELLOW);
    expect(changedOutside(before, after, [[150, 142, 200, 192]])).toBe(0);
    let listed = pageObjects(d, 0);
    expect(listed.map((o) => o.bounds)).toEqual([blue.bounds, line.bounds, red.bounds]);
    check(d);

    sendToBack(d, 0, listed[2]);
    expect(identical(render(d), before)).toBe(true);
    listed = pageObjects(d, 0);
    expect(listed.map((o) => o.bounds)).toEqual([red.bounds, blue.bounds, line.bounds]);
    // The line, sent under everything, keeps its green and its width though they are set late.
    sendToBack(d, 0, listed[2]);
    expect(identical(render(d), before)).toBe(true);
    expect(pageObjects(d, 0).map((o) => o.bounds)).toEqual([line.bounds, red.bounds, blue.bounds]);
    // The picture to the back: the box covers its corner.
    sendToBack(d, 0, pageObjects(d, 0)[2]);
    after = render(d);
    expectColor(after, 175, 792 - 625, BLUE);
    expectColor(after, 225, 792 - 575, YELLOW);
    expectColor(after, 450, 792 - 600, GREEN);
    check(d);
  });

  it("carries the state a drawing was painted in, and leaves behind what later content needs", () => {
    // The drawing sets blue between its two boxes; the box after it relies on that. The content ends with a q open.
    const d = one("0 1 0 rg 1 0 0 1 0 10 cm\n1 0 0 rg 100 100 50 50 re f 0 0 1 rg 150 100 50 50 re f\n300 100 50 50 re f\n0 g 90 90 30 30 re f q 0.5 g\n");
    const before = render(d);
    expectColor(before, 110, 792 - 115, BLACK);
    const [drawing] = pageObjects(d, 0);
    bringToFront(d, 0, drawing);
    const after = render(d);
    expectColor(after, 110, 792 - 115, RED);
    expectColor(after, 175, 792 - 135, BLUE);
    expectColor(after, 325, 792 - 135, BLUE);
    expectColor(after, 95, 792 - 105, BLACK);
    expect(changedOutside(before, after, [[100, 792 - 130, 120, 792 - 110]])).toBe(0);
    expect(pageObjects(d, 0).map((o) => o.bounds).pop()).toEqual(drawing.bounds);
    check(d);
  });

  it("refuses to reorder what is drawn inside a clipped area", () => {
    const d = one("0 0 300 300 re W n 1 0 0 rg 100 100 50 50 re f\n");
    expect(() => bringToFront(d, 0, pageObjects(d, 0)[0])).toThrow("clipped area");
  });
});

describe("with headers, footers and watermarks", () => {
  const header = {
    slots: { headerCenter: "Page <<n>> of <<N>>" }, font: "sans" as const, size: 12, color: [0, 0, 0] as Rgb,
    margins: { left: 36, top: 24, right: 36, bottom: 24 }, range: { from: 0, to: 0, subset: "all" as const },
    startNumber: 1, dateText: "", fileName: "",
  };
  const background = { content: { color: [0.9, 0.95, 1] as Rgb }, opacity: 1, scale: 0.5, range: { from: 0, to: 0, subset: "all" as const } };
  const watermark = {
    content: { image: quarters().asPNG().slice() }, rotation: 0, opacity: 1, scale: null,
    position: { x: "center" as const, y: "center" as const, dx: 0, dy: 0 }, behind: false, range: { from: 0, to: 0, subset: "all" as const },
  };

  it("leaves out what they draw, and edits the page's own content around them", () => {
    const content = PICTURE + "1 0 0 rg 300 300 100 50 re f q 0 0 1 rg\n";
    const d = one(content);
    const plainList = pageObjects(d, 0);
    stamping.setBackground(d, background);
    stamping.setHeaderFooter(d, header);
    stamping.setWatermark(d, watermark as never);
    const listed = pageObjects(d, 0);
    expect(listed.map((o) => [o.kind, o.bounds])).toEqual(plainList.map((o) => [o.kind, o.bounds]));
    expect(listed.every((o) => o.editable)).toBe(true);

    const before = render(d);
    transformObject(d, 0, listed[1], move(0, 100));
    const moved = pageObjects(d, 0)[1];
    let after = render(d);
    expectBoxDrawn(after, [300, 542, 400, 592], (x, y) => expectColor(after, x, y, RED));
    expect(changedOutside(before, after, [listed[1].bounds, moved.bounds])).toBe(0);
    addImage(d, 0, plain(GREEN), [500, 700, 540, 740]);
    bringToFront(d, 0, pageObjects(d, 0)[0]);
    deleteObject(d, 0, pageObjects(d, 0)[0]);
    after = render(d);
    expectColor(after, 520, 720, GREEN);
    expect(pageObjects(d, 0).map((o) => o.kind)).toEqual(["image", "image"]);
    const { text } = check(d);
    expect(text[0]).toContain("Page 1 of 1");

    // They are still known as stamps, and come off leaving the edited content.
    const kept = stamping.stamped(d);
    expect(kept.headerFooter && kept.watermark && kept.background).toBeTruthy();
    stamping.setHeaderFooter(d, null);
    stamping.setWatermark(d, null);
    stamping.setBackground(d, null);
    expect(check(d).text[0]).not.toContain("Page 1 of 1");
    const bare = render(d);
    expectColor(bare, 520, 720, GREEN);
    expectColor(bare, 306, 396, WHITE);
    expect(pageObjects(d, 0).map((o) => o.kind)).toEqual(["image", "image"]);
  });
});

describe("real files", () => {
  for (const name of ["sample.pdf", "tier1.pdf"]) {
    it("lists every page of " + name + " and moves its first movable object", () => {
      const d = open(fixture(name));
      let moved = false;
      for (let p = 0; p < d.countPages(); p++) {
        const listed = pageObjects(d, p);
        for (const o of listed) {
          expect(o.bounds.every(Number.isFinite)).toBe(true);
          expect(o.bounds[2]).toBeGreaterThanOrEqual(o.bounds[0]);
          expect(o.bounds[3]).toBeGreaterThanOrEqual(o.bounds[1]);
        }
        const first = listed.find((o) => o.editable);
        if (!first || moved) continue;
        const before = render(d, p);
        transformObject(d, p, first, move(7, 5));
        const now = pageObjects(d, p)[first.id];
        close(now.quad, first.quad.map((v, k) => v + (k % 2 ? 5 : 7)), 1);
        expect(changedOutside(before, render(d, p), [first.bounds, now.bounds])).toBe(0);
        moved = true;
      }
      notes.push(name + ": " + Array.from({ length: d.countPages() }, (_, p) => pageObjects(d, p).length).join(", ") + " objects per page; moved one: " + moved);
      check(d);
      validatePdf(d.saveToBuffer("incremental").asUint8Array().slice());
    });
  }
});

describe("speed", () => {
  it("lists a page of 20,000 path operators quickly", () => {
    // 4,000 shapes of five operators each: a third touch their neighbours, the rest stand apart.
    let content = "";
    for (let k = 0; k < 4000; k++) {
      const x = (k % 80) * 7 + (k % 3 ? 0 : 0.5);
      const y = Math.floor(k / 80) * 15;
      content += k % 5 ? "" : (k % 255) / 255 + " 0 0 rg ";
      content += x + " " + y + " m " + (x + 5) + " " + y + " l " + (x + 5) + " " + (y + 9) + " " + x + " " + (y + 9) + " " + x + " " + (y + 4) + " c h f\n";
    }
    const d = one(content);
    const time = (run: () => void) => {
      run();
      let best = Infinity;
      for (let k = 0; k < 5; k++) {
        const start = performance.now();
        run();
        best = Math.min(best, performance.now() - start);
      }
      return best;
    };
    let count = 0;
    const listing = time(() => (count = pageObjects(d, 0).length));
    const [first] = pageObjects(d, 0);
    let scratch = d;
    const moving = time(() => {
      scratch = one(content);
      transformObject(scratch, 0, pageObjects(scratch, 0)[0], move(1, 1));
    });
    notes.push("20,000 path operators (" + content.length + " bytes), " + count + " objects: listing " + listing.toFixed(1) + " ms, building and moving one " + moving.toFixed(1) + " ms");
    expect(count).toBeGreaterThan(100);
    expect(first.kind).toBe("path");
    expect(listing).toBeLessThan(LISTING_LIMIT_MS);
    check(scratch);
  });
});

/** Five times the 5.5 ms listing took when this was written (the test prints what it measures). */
const LISTING_LIMIT_MS = 30;
