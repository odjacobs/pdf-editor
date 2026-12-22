/// Drawing in strips, engines that follow another's edits, and page sizes.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { fixture, matchesGolden, mupdf, openFixture } from "./helpers";

describe("drawing in strips", () => {
  it("gives the same picture as drawing the page whole", () => {
    const { engine } = openFixture("sample.pdf");
    engine.addAnnotation(0, { type: "Circle", rect: [100, 300, 400, 600], color: [0, 0.5, 0], width: 3 });
    const whole = engine.renderPage(0, 1.5);
    const want = new Uint8Array(whole.pixels!);
    const cuts = [0, 200, 201, 700, whole.height];
    for (let i = 0; i + 1 < cuts.length; i++) {
      const strip = engine.renderPage(0, 1.5, [0, cuts[i], whole.width, cuts[i + 1]]);
      expect([strip.width, strip.height, strip.left, strip.top]).toEqual([whole.width, cuts[i + 1] - cuts[i], 0, cuts[i]]);
      // Where a cut crosses a smoothed edge, MuPDF rounds a few values
      // differently: too little to see, and only in the rows beside the cut.
      const got = new Uint8Array(strip.pixels!);
      const start = strip.top * whole.width * 4;
      let differing = 0;
      for (let k = 0; k < got.length; k++) {
        const off = Math.abs(got[k] - want[start + k]);
        if (!off) continue;
        differing++;
        expect(off).toBeLessThanOrEqual(16);
        const row = strip.top + Math.floor(k / 4 / whole.width);
        expect(cuts.some((cut) => row === cut || row === cut - 1)).toBe(true);
      }
      expect(differing).toBeLessThan(40);
    }
  });
});

describe("drawing part of a page", () => {
  it("gives that part of the whole picture", () => {
    const { engine } = openFixture("sample.pdf");
    const whole = engine.renderPage(0, 2);
    const want = new Uint8Array(whole.pixels!);
    const [left, top, right, bottom] = [100, 150, 700, 420];
    const part = engine.renderPage(0, 2, [left, top, right, bottom]);
    expect([part.width, part.height, part.left, part.top]).toEqual([600, 270, 100, 150]);
    const got = new Uint8Array(part.pixels!);
    let differing = 0;
    for (let y = 0; y < part.height; y++) {
      for (let k = 0; k < part.width * 4; k++) {
        if (Math.abs(got[y * part.width * 4 + k] - want[((top + y) * whole.width + left) * 4 + k]) > 16) differing++;
      }
    }
    expect(differing).toBe(0);
    // An area hanging off the page is cut down to the page.
    expect(engine.renderPage(0, 1, [500, 700, 900, 900])).toMatchObject({ width: 112, height: 92 });
  });
});

describe("an engine that only draws", () => {
  it("shows what the editing engine shows, through edits, undo and redo", () => {
    const editor = createEngine(mupdf);
    const drawer = createEngine(mupdf);
    editor.open(fixture("sample.pdf"));
    drawer.open(fixture("sample.pdf"));
    let known: number[] = [];
    const sync = (history: { ids: number[]; position: number }) => {
      let keep = 0;
      while (keep < known.length && known[keep] === history.ids[keep]) keep++;
      drawer.follow(keep, editor.sections(keep), history.position);
      known = history.ids;
      const [a, b] = [editor.renderPage(0, 0.5), drawer.renderPage(0, 0.5)];
      expect(Buffer.compare(new Uint8Array(a.pixels!), new Uint8Array(b.pixels!))).toBe(0);
      expect(drawer.getAnnotations(0).length).toBe(editor.getAnnotations(0).length);
    };
    const box = (x: number) => ({ type: "Square" as const, rect: [x, 100, x + 60, 160] as [number, number, number, number], color: [1, 0, 0] as [number, number, number], width: 2 });
    sync(editor.addAnnotation(0, box(100)).history);
    sync(editor.addAnnotation(0, box(200)).history);
    sync(editor.undo().history);
    sync(editor.addAnnotation(0, box(300)).history); // replaces the undone edit
    sync(editor.undo().history);
    sync(editor.undo().history);
    sync(editor.redo().history);
    sync(editor.rotatePages([0], 90).history);
  });
});

describe("page sizes", () => {
  /** What MuPDF itself says once it has loaded each page. */
  const loaded = (bytes: Uint8Array) => {
    const doc = mupdf.Document.openDocument(bytes, "application/pdf");
    return Array.from({ length: doc.countPages() }, (_, i) => {
      const [x0, y0, x1, y1] = doc.loadPage(i).getBounds();
      return { width: x1 - x0, height: y1 - y0 };
    });
  };

  it("match the sizes of the loaded pages", () => {
    const files = ["sample.pdf", "form.pdf"].map(fixture);
    // Rotated and cropped pages, and one measured in larger units.
    const odd = mupdf.Document.openDocument(fixture("sample.pdf"), "application/pdf").asPDF()!;
    odd.findPage(0).put("Rotate", 90);
    odd.findPage(1).put("Rotate", 270);
    odd.findPage(2).put("CropBox", [50, 60, 400, 500]);
    odd.findPage(3).put("UserUnit", 2);
    odd.findPage(4).put("MediaBox", [612, 792, 0, 0]);
    files.push(odd.saveToBuffer("").asUint8Array().slice());
    // A real book kept beside the project for testing, when it is there.
    const book = path.resolve(import.meta.dirname, "..", "The Goal, The Process of Ongoing Improvement.pdf");
    if (fs.existsSync(book)) files.push(new Uint8Array(fs.readFileSync(book)));
    for (const bytes of files) {
      const engine = createEngine(mupdf);
      const got = engine.open(bytes).pages;
      const want = loaded(bytes);
      expect(got.length).toBe(want.length);
      got.forEach((page, i) => {
        expect(page.width).toBeCloseTo(want[i].width, 2);
        expect(page.height).toBeCloseTo(want[i].height, 2);
      });
    }
  });
});

describe("drawing after the change of drawing method", () => {
  it("still matches the stored pictures", () => {
    const { engine } = openFixture("form.pdf");
    expect(matchesGolden("form-page-1", engine.renderPage(0, 1))).toBe(true);
  });
});
