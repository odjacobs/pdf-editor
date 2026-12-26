import path from "node:path";
import { describe, expect, it } from "vitest";
import { createWorker } from "tesseract.js";
import { createEngine } from "../src/engine/engine";
import { glyphlessFont } from "../src/engine/ocr";
import type { OcrPage } from "../src/engine/types";
import { pageOf, pgm } from "../src/ocr/tesseract";
import { makePdf, mupdf, t, validatePdf } from "./helpers";

/** A page that is a picture of text: what a scanner makes. */
function scanned(lines: string[], turn = 0) {
  const source = createEngine(mupdf);
  source.open(makePdf([lines.map((line, n) => t("F1", 14, 72, 100 + n * 30, line)).join("")]));
  const picture = source.exportImage(0, { format: "png", dpi: 200, gray: true });
  const engine = createEngine(mupdf);
  engine.open(source.pdfFromImages([{ bytes: picture }], { page: "image" }));
  if (turn) engine.rotatePages([0], turn);
  return engine;
}

/** What a reader would give for the two lines of `scanned`, had it read them perfectly. */
const read = (page: number): OcrPage => ({
  page,
  lines: [
    {
      size: 14,
      words: [
        { text: "Counted", box: [72, 89, 124, 103], baseline: [72, 100, 124, 100], confidence: 95 },
        { text: "pallets", box: [128, 89, 168, 103], baseline: [128, 100, 168, 100], confidence: 95 },
      ],
    },
    { size: 14, words: [{ text: "Größe 日本語 ½", box: [72, 119, 190, 133], baseline: [72, 130, 190, 130], confidence: 90 }] },
  ],
});

const saved = (engine: ReturnType<typeof createEngine>) => engine.save({}).bytes!;

describe("pages that want reading", () => {
  it("are those with a picture and no text", () => {
    const engine = createEngine(mupdf);
    const picture = scanned(["Counted pallets"]).exportImage(0, { format: "png", dpi: 50 });
    const pictures = createEngine(mupdf);
    pictures.open(pictures.pdfFromImages([{ bytes: picture }], { page: "image" }));
    const scan = saved(pictures);
    engine.open(makePdf([t("F1", 12, 72, 100, "Text that can be selected"), ""]));
    expect(engine.ocrPlan([0, 1])).toEqual({ pages: [], withText: [0] });
    engine.open(scan);
    expect(engine.ocrPlan([0])).toEqual({ pages: [0], withText: [] });
    engine.applyOcr([read(0)]);
    // Read once, a page has text and is not read again.
    expect(engine.ocrPlan([0])).toEqual({ pages: [], withText: [0] });
  });

  it("are drawn in grays for the reader, at the resolution asked", () => {
    const engine = scanned(["Counted pallets"]);
    const input = engine.ocrInput(0, 150);
    expect([input.width, input.height, input.dpi]).toEqual([1275, 1650, 150]);
    expect(input.pixels).toHaveLength(1275 * 1650);
    // Paper is white; the letters are dark, about where they were set.
    expect(input.pixels[0]).toBe(255);
    const row = Math.round((95 / 72) * 150);
    const dark = input.pixels.subarray(row * 1275 + 150, row * 1275 + 350).filter((v) => v < 100).length;
    expect(dark).toBeGreaterThan(10);
    const file = pgm(input);
    expect(new TextDecoder().decode(file.subarray(0, 17))).toBe("P5\n1275 1650\n255\n");
    expect(file).toHaveLength(17 + 1275 * 1650);
    expect(() => engine.ocrInput(0, 10)).toThrow(/between 72 and 1200/);
    expect(() => engine.ocrInput(3, 150)).toThrow();
  });
});

describe("text that was read", () => {
  it("is set in a font that programs can load", () => {
    const font = new mupdf.Font("GlyphLessFont", glyphlessFont());
    expect(font.advanceGlyph(0)).toBeCloseTo(0.5, 3);
  });

  it("can be found, selected and copied, and is not seen", () => {
    const engine = scanned(["Counted pallets"]);
    const before = engine.exportImage(0, { format: "png", dpi: 72 });
    const info = engine.applyOcr([read(0)]);
    expect(info.canUndo).toBe(true);
    // Nothing on the page looks any different.
    expect(Buffer.from(engine.exportImage(0, { format: "png", dpi: 72 })).equals(Buffer.from(before))).toBe(true);
    const bytes = saved(engine);
    const { text } = validatePdf(bytes);
    expect(text[0]).toContain("Counted pallets");
    // Every language's letters come back as they went in.
    expect(text[0]).toContain("Größe 日本語 ½");
    // Found where the reader said the word is.
    const [{ hits }] = engine.searchPages("pallets", {}, 0, 1);
    expect(hits).toHaveLength(1);
    const xs = hits[0].quads[0].filter((_, i) => i % 2 === 0);
    const ys = hits[0].quads[0].filter((_, i) => i % 2 === 1);
    expect(Math.min(...xs)).toBeCloseTo(128, 0);
    expect(Math.max(...xs)).toBeCloseTo(168, 0);
    expect(Math.min(...ys)).toBeGreaterThan(84);
    expect(Math.max(...ys)).toBeLessThan(106);
    // The font is in the file, once, however many pages use it.
    const doc = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;
    const fonts = doc.findPage(0).get("Resources", "Font");
    expect(fonts.get("OcrText", "BaseFont").asName()).toBe("GlyphLessFont");
    expect(fonts.get("OcrText", "DescendantFonts").get(0).get("FontDescriptor", "FontFile2").isStream()).toBe(true);
  });

  it("is one step to undo", () => {
    const engine = scanned(["Counted pallets"]);
    engine.applyOcr([read(0)]);
    expect(engine.searchPages("pallets", {}, 0, 1)).toHaveLength(1);
    expect(engine.undo().canUndo).toBe(false);
    expect(engine.searchPages("pallets", {}, 0, 1)).toHaveLength(0);
    engine.redo();
    expect(engine.searchPages("pallets", {}, 0, 1)).toHaveLength(1);
  });

  it("lands in the right place on a page that is turned", () => {
    const engine = scanned(["Counted pallets"], 90);
    // The page is now 792 wide and 612 high; say the word was read near its top-left.
    engine.applyOcr([{ page: 0, lines: [{ size: 12, words: [{ text: "Sideways", box: [100, 50, 160, 62], baseline: [100, 60, 160, 60], confidence: 90 }] }] }]);
    const [{ hits }] = engine.searchPages("Sideways", {}, 0, 1);
    const xs = hits[0].quads[0].filter((_, i) => i % 2 === 0);
    const ys = hits[0].quads[0].filter((_, i) => i % 2 === 1);
    expect(Math.min(...xs)).toBeCloseTo(100, 0);
    expect(Math.max(...xs)).toBeCloseTo(160, 0);
    expect(Math.max(...ys)).toBeLessThan(66);
    expect(Math.min(...ys)).toBeGreaterThan(44);
    validatePdf(saved(engine));
  });

  it("follows a line that slopes", () => {
    const engine = scanned(["Counted pallets"]);
    engine.applyOcr([{ page: 0, lines: [{ size: 12, words: [{ text: "Sloping", box: [100, 300, 180, 330], baseline: [100, 310, 180, 330], confidence: 90 }] }] }]);
    const [{ hits }] = engine.searchPages("Sloping", {}, 0, 1);
    const [x0, y0, x1, y1] = hits[0].quads[0];
    // The top edge of the hit runs down to the right as the baseline does: 20 down in 80 across.
    expect((y1 - y0) / (x1 - x0)).toBeCloseTo(0.25, 1);
  });

  it("uses one font for a document read in two goes", () => {
    const source = scanned(["Counted pallets"]);
    const picture = source.exportImage(0, { format: "png", dpi: 50 });
    const engine = createEngine(mupdf);
    engine.open(engine.pdfFromImages([{ bytes: picture }, { bytes: picture }], { page: "image" }));
    engine.applyOcr([{ ...read(0), page: 0 }]);
    engine.applyOcr([{ ...read(0), page: 1 }]);
    const bytes = saved(engine);
    const doc = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;
    const font = (n: number) => doc.findPage(n).get("Resources", "Font", "OcrText");
    expect(font(0).asIndirect()).toBe(font(1).asIndirect());
    expect(validatePdf(bytes).text[1]).toContain("Counted pallets");
  });

  it("refuses a page that is not there, and changes nothing", () => {
    const engine = scanned(["Counted pallets"]);
    expect(() => engine.applyOcr([read(0), read(4)])).toThrow(/no page 5/);
    expect(engine.searchPages("pallets", {}, 0, 1)).toHaveLength(0);
  });
});

describe("Tesseract", () => {
  it("reads a scanned page, and its words are found where they are printed", async () => {
    const engine = scanned(["Every pallet is counted twice.", "Walk only on the marked paths."]);
    const worker = await createWorker("eng", 1, { langPath: path.resolve("node_modules/@tesseract.js-data/eng/4.0.0"), cacheMethod: "none" });
    try {
      const input = engine.ocrInput(0, 300);
      const { data } = await worker.recognize(Buffer.from(pgm(input)), {}, { blocks: true, text: false });
      const page = pageOf(data, input);
      expect(page.lines.map((line) => line.words.map((w) => w.text).join(" "))).toEqual(["Every pallet is counted twice.", "Walk only on the marked paths."]);
      // The type was 14 points.
      expect(page.lines[0].size).toBeGreaterThan(11);
      expect(page.lines[0].size).toBeLessThan(17);
      engine.applyOcr([page]);
    } finally {
      await worker.terminate();
    }
    const { text } = validatePdf(saved(engine));
    expect(text[0].replace(/\s+/g, " ")).toContain("Every pallet is counted twice. Walk only on the marked paths.");
    // "marked" is found where it is in the page the scan was made of.
    const source = createEngine(mupdf);
    source.open(makePdf([t("F1", 14, 72, 100, "Every pallet is counted twice.") + t("F1", 14, 72, 130, "Walk only on the marked paths.")]));
    const edges = (e: ReturnType<typeof createEngine>) => {
      const [{ hits }] = e.searchPages("marked", {}, 0, 1);
      const xs = hits[0].quads[0].filter((_, i) => i % 2 === 0);
      const ys = hits[0].quads[0].filter((_, i) => i % 2 === 1);
      return [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    };
    const [was, is] = [edges(source), edges(engine)];
    expect(Math.abs(is[0] - was[0])).toBeLessThan(3);
    expect(Math.abs(is[1] - was[1])).toBeLessThan(5);
    expect(Math.abs(is[2] - was[2])).toBeLessThan(6);
    expect(Math.abs(is[3] - was[3])).toBeLessThan(6);
  }, 120_000);

  it("leaves out what it is not sure is a word", () => {
    const input = { page: 0, pixels: new Uint8Array(0), width: 3000, height: 3000, dpi: 300 };
    const word = (text: string, confidence: number, x0: number) => ({ text, confidence, bbox: { x0, y0: 100, x1: x0 + 90, y1: 150 } });
    const line = { words: [word("clear", 92, 300), word("~;", 4, 400), word("words", 71, 500)], baseline: { x0: 300, y0: 145, x1: 590, y1: 145 }, bbox: { x0: 300, y0: 100, x1: 590, y1: 150 } };
    const page = pageOf({ blocks: [{ paragraphs: [{ lines: [line, { ...line, words: [word("'", 2, 300)] }] }] }] }, input);
    expect(page.lines).toHaveLength(1);
    expect(page.lines[0].words.map((w) => w.text)).toEqual(["clear", "words"]);
    expect(page.lines[0].words[0].box).toEqual([72, 24, 93.6, 36]);
    expect(page.lines[0].words[0].baseline[1]).toBeCloseTo(34.8);
    expect(pageOf({ blocks: null }, input).lines).toEqual([]);
  });
});
