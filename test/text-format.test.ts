import type * as MuPDF from "mupdf";
import { describe, expect, it } from "vitest";
import type { TextBox } from "../src/engine/edit-types";
import { searchPages } from "../src/engine/search";
import { createTextEditor, formatRange, partsFromEdit } from "../src/engine/text-edit";
import { MISSING_GLYPHS, type Rect, type TextStyle } from "../src/engine/types";
import { fixture, matchesGolden, mupdf, validatePdf } from "./helpers";

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Page = InstanceType<typeof mupdf.PDFPage>;

const open = (name: string) => mupdf.Document.openDocument(fixture(name), "application/pdf").asPDF()!;
const saved = (d: Doc) => validatePdf(d.saveToBuffer("").asUint8Array().slice());
const flat = (s: string) => s.replace(/\s+/g, " ").trim();

/** A one-page document with three of the standard fonts, not embedded, as F1 (Helvetica), F2 (bold) and F3 (Times italic). */
function build(content: string, options: { rotate?: 0 | 90 | 180 | 270; media?: Rect; crop?: Rect } = {}): Doc {
  const d = new mupdf.PDFDocument();
  const fonts = d.newDictionary();
  [["F1", "Helvetica"], ["F2", "Helvetica-Bold"], ["F3", "Times-Italic"]].forEach(([key, base]) => {
    const font = d.newDictionary();
    font.put("Type", d.newName("Font"));
    font.put("Subtype", d.newName("Type1"));
    font.put("BaseFont", d.newName(base));
    font.put("Encoding", d.newName("WinAnsiEncoding"));
    fonts.put(key, d.addObject(font));
  });
  const resources = d.newDictionary();
  resources.put("Font", fonts);
  const page = d.addPage(options.media ?? [0, 0, 612, 792], options.rotate ?? 0, resources, content);
  if (options.crop) {
    const box = d.newArray();
    for (const v of options.crop) box.push(d.newReal(v));
    page.put("CropBox", box);
  }
  d.insertPage(-1, page);
  return d;
}

/** The page drawn at one pixel a point, as matchesGolden takes it. */
function picture(page: Page) {
  const pixmap = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true);
  const [width, height] = [pixmap.getWidth(), pixmap.getHeight()];
  const rgb = pixmap.getPixels();
  const pixels = new Uint8Array(width * height * 4).fill(255);
  for (let i = 0, j = 0; i < width * height * 3; i += 3, j += 4) pixels.set(rgb.subarray(i, i + 3), j);
  pixmap.destroy();
  return { width, height, pixels: pixels.buffer };
}

/** The last thing added to the page's content. */
function lastContent(page: Page): string {
  const contents = page.getObject().get("Contents");
  return contents.get(contents.length - 1).readStream().asString();
}

const black: TextStyle = { family: "sans", bold: false, italic: false, size: 12, color: [0, 0, 0] };
const LOREM = "The quick brown fox jumps over the lazy dog while the warehouse sleeps and nobody counts the pallets";

const THREE_LINES = [
  "BT /F1 12 Tf 14 TL 72 700 Td",
  "(The quick brown fox jumps over the lazy dog and runs over) Tj T*",
  "(the hill to find another fox sleeping under the old oak) Tj T*",
  "(tree. A fox is a fox, and foxes are not Fox or FOX.) Tj ET",
  "BT /F1 12 Tf 72 600 Td (Hello wor) Tj /F2 12 Tf (ld of bold) Tj ET",
].join("\n");

describe("formatting replaced text", () => {
  it("sets parts of a line in other faces, sizes and colours", () => {
    const d = open("sample.pdf");
    const ed = createTextEditor(mupdf);
    const page = (d.loadPage(0) as MuPDF.PDFPage);
    const line = ed.readLines(page).find((l) => l.text.includes("quick brown fox"))!;
    ed.replaceLine(d, page, line, [
      { text: "Plain then ", run: 0 },
      { text: "bold", run: 0, format: { bold: true } },
      { text: " then ", run: 0 },
      { text: "red serif italic", run: 0, format: { family: "serif", italic: true, color: [1, 0, 0], size: 10 } },
      { text: " and ", run: 0 },
      { text: "mono", run: 0, format: { family: "mono" } },
    ]);
    const after = ed.readLines(page).find((l) => l.text.startsWith("Plain then"))!;
    expect(after.text).toBe("Plain then bold then red serif italic and mono");
    expect(after.origin[1]).toBeCloseTo(line.origin[1], 2);
    const look = after.runs.map((r) => [r.text.trim(), r.style.family, r.style.bold, r.style.italic, r.style.size]);
    // (A space takes the style of what is before it.)
    expect(look).toEqual([
      ["Plain then", "sans", false, false, 14],
      ["bold", "sans", true, false, 14],
      ["then", "sans", false, false, 14],
      ["red serif italic", "serif", false, true, 10],
      ["and", "sans", false, false, 14],
      ["mono", "mono", false, false, 14],
    ]);
    const red = after.runs.find((r) => r.text.includes("red serif"))!.style.color;
    expect(red.map((v) => +v.toFixed(2))).toEqual([1, 0, 0]);
    expect(saved(d).text[0]).toContain("Plain then bold then red serif italic and mono");
  });

  it("sets a paragraph with formatted parts and draws it the same as before", () => {
    const d = open("tier1.pdf");
    const ed = createTextEditor(mupdf);
    const page = (d.loadPage(0) as MuPDF.PDFPage);
    const paragraph = ed.readParagraphs(page).find((p) => p.text.includes("warehouse handbook"))!;
    expect(paragraph.lineCount).toBe(3);
    const parts = formatRange(
      formatRange(
        formatRange([{ text: "Stock is counted every Friday by two people, and a third signs the sheet before it is filed away.", run: 0 }], 9, 16, { bold: true }),
        23, 29, { italic: true, color: [0, 0.3, 0.8] }),
      51, 56, { family: "serif", size: 16 });
    ed.replaceParagraph(d, page, paragraph, parts);
    const after = ed.readParagraphs(page).find((p) => p.text.startsWith("Stock is"))!;
    expect(after.text).toBe("Stock is counted every Friday by two people, and a third signs the sheet before it is filed away.");
    const run = (word: string) => after.runs.find((r) => r.text.includes(word))!.style;
    expect(run("counted")).toMatchObject({ bold: true, italic: false, family: "sans", size: 12 });
    expect(run("Friday")).toMatchObject({ bold: false, italic: true });
    expect(run("Friday").color[2]).toBeCloseTo(0.8, 2);
    expect(run("third")).toMatchObject({ family: "serif", size: 16 });
    expect(matchesGolden("text-formatted-paragraph", picture(page))).toBe(true);
    saved(d);
  });

  it("scales the line pitch when the whole paragraph changes size, and not otherwise", () => {
    const text = "Every aisle has a number and every shelf a letter, so that a place can be said in two words and found by anyone.";
    const baselines = (size: number | null, some = false) => {
      const d = open("tier1.pdf");
      const ed = createTextEditor(mupdf);
      const page = (d.loadPage(1) as MuPDF.PDFPage);
      const paragraph = ed.readParagraphs(page).find((p) => p.text.includes("warehouse handbook"))!;
      const format = size ? { size } : undefined;
      ed.replaceParagraph(d, page, paragraph, some
        ? [{ text: text.slice(0, 30), run: 0, format }, { text: text.slice(30), run: 0 }]
        : [{ text, run: 0, format }]);
      const lines = ed.readLines(page).filter((l) => l.bounds[1] > paragraph.bounds[1] - 2 && l.bounds[3] < 300);
      expect(flat(lines.map((l) => l.text).join(" "))).toBe(text);
      saved(d);
      return { top: lines[0].bounds[1], was: paragraph.bounds[1], ys: lines.map((l) => l.origin[1]), size: lines[0].runs[0].style.size };
    };
    const plain = baselines(null);
    const small = baselines(9);
    const large = baselines(15);
    const mixed = baselines(9, true);
    const pitch = (b: { ys: number[] }) => b.ys[1] - b.ys[0];
    expect(plain.size).toBe(12);
    expect(small.size).toBe(9);
    expect(pitch(small)).toBeCloseTo(pitch(plain) * 0.75, 1);
    expect(pitch(large)).toBeCloseTo(pitch(plain) * 1.25, 1);
    expect(pitch(mixed)).toBeCloseTo(pitch(plain), 1);
    // The top of the paragraph stays where it was.
    expect(small.top).toBeCloseTo(small.was, 0);
    expect(large.top).toBeCloseTo(large.was, 0);
  });

  it("uses the document's own font for a face it has, a standard font otherwise", () => {
    const d = build(THREE_LINES);
    const ed = createTextEditor(mupdf);
    const page = (d.loadPage(0) as MuPDF.PDFPage);
    const line = () => ed.readLines(page).find((l) => /^Hello/.test(l.text))!;
    expect(line().runs.map((r) => r.style.bold)).toEqual([false, true]);
    // Bold asked of the plain run: the line's own bold font has it.
    ed.replaceLine(d, page, line(), [{ text: "Hello ", run: 0 }, { text: "there", run: 0, format: { bold: true } }]);
    expect(lastContent(page)).not.toContain("/PdfEd-");
    expect(line().runs.map((r) => [r.text.trim(), r.style.bold])).toEqual([["Hello", false], ["there", true]]);
    // Bold italic: nothing on the line is that.
    ed.replaceLine(d, page, line(), [{ text: "Hello ", run: 0 }, { text: "there", run: 1, format: { italic: true } }]);
    expect(lastContent(page)).toContain("/PdfEd-Helvetica-BoldOblique");
    expect(line().runs[1].style).toMatchObject({ bold: true, italic: true, family: "sans" });
    saved(d);
  });

  it("builds parts from an edited string and formats a range of them", () => {
    const runs = [{ text: "Hello wor" }, { text: "ld of bold" }];
    expect(partsFromEdit(runs, "Hello world of bold")).toEqual([{ text: "Hello wor", run: 0 }, { text: "ld of bold", run: 1 }]);
    expect(partsFromEdit(runs, "Hello big world of bold")).toEqual([{ text: "Hello big wor", run: 0 }, { text: "ld of bold", run: 1 }]);
    expect(partsFromEdit(runs, "Hello world of gold!")).toEqual([{ text: "Hello wor", run: 0 }, { text: "ld of gold!", run: 1 }]);
    expect(partsFromEdit(runs, "Yo world of bold")).toEqual([{ text: "Yo wor", run: 0 }, { text: "ld of bold", run: 1 }]);
    expect(partsFromEdit(runs, "")).toEqual([]);
    expect(partsFromEdit([{ text: "aaa" }], "aaaa")).toEqual([{ text: "aaaa", run: 0 }]);
    const parts = formatRange(partsFromEdit(runs, "Hello world of bold"), 6, 11, { italic: true });
    expect(parts).toEqual([
      { text: "Hello ", run: 0 },
      { text: "wor", run: 0, format: { italic: true } },
      { text: "ld", run: 1, format: { italic: true } },
      { text: " of bold", run: 1 },
    ]);
    expect(formatRange(parts, 6, 9, { size: 9 })[1]).toEqual({ text: "wor", run: 0, format: { italic: true, size: 9 } });
  });
});

describe("adding text", () => {
  const boxes: [string, TextBox, TextStyle][] = [
    ["left", { at: [72, 220], width: 200, align: "left" }, black],
    ["center", { at: [330, 220], width: 200, align: "center" }, { ...black, family: "serif", italic: true, color: [0.7, 0, 0] }],
    ["right", { at: [72, 330], width: 180, align: "right", leading: 1.5 }, { ...black, family: "mono", bold: true, size: 10 }],
  ];

  for (const name of ["sample.pdf", "tier1.pdf"]) {
    it("adds wrapped text in each alignment to " + name + ", read back as a paragraph each", () => {
      const d = open(name);
      const ed = createTextEditor(mupdf);
      const page = (d.loadPage(name === "sample.pdf" ? 0 : 2) as MuPDF.PDFPage);
      const count = ed.readParagraphs(page).length;
      for (const [, box, style] of boxes) ed.addText(d, page, box, LOREM, style);
      const paragraphs = ed.readParagraphs(page);
      expect(paragraphs).toHaveLength(count + 3);
      for (const [align, box, style] of boxes) {
        const p = paragraphs.find((q) => Math.abs(q.bounds[1] - box.at[1]) < 1 && q.bounds[0] >= box.at[0] - 1 && q.bounds[0] < box.at[0] + box.width!)!;
        expect(p, align).toBeDefined();
        expect(p.text).toBe(LOREM);
        expect(p.align).toBe(align);
        expect(p.lineCount).toBeGreaterThan(2);
        expect(p.bounds[2]).toBeLessThanOrEqual(box.at[0] + box.width! + 0.1);
        expect(p.runs).toHaveLength(1);
        expect(p.runs[0].style).toMatchObject({ family: style.family, bold: style.bold, italic: style.italic, size: style.size });
        expect(p.runs[0].style.color[0]).toBeCloseTo(style.color[0], 2);
        expect(p.pitch).toBeCloseTo(style.size * (box.leading ?? 1.2), 1);
        if (align === "right") expect(p.bounds[2]).toBeCloseTo(box.at[0] + box.width!, 0);
        if (align === "center") expect((p.lines[1].box.a0 + p.lines[1].box.a1) / 2).toBeCloseTo(box.at[0] + box.width! / 2, 0);
      }
      if (name === "sample.pdf") expect(matchesGolden("text-added-aligned", picture(page))).toBe(true);
      expect(flat(saved(d).text[name === "sample.pdf" ? 0 : 2])).toContain(LOREM);
    });
  }

  it("can be edited afterwards", () => {
    const d = open("sample.pdf");
    const ed = createTextEditor(mupdf);
    const page = (d.loadPage(0) as MuPDF.PDFPage);
    ed.addText(d, page, { at: [72, 300], width: 220 }, LOREM, black);
    const added = ed.readParagraphs(page).find((p) => p.text === LOREM)!;
    ed.replaceParagraph(d, page, added, [{ text: LOREM.replace("lazy dog", "sleeping cat"), run: 0 }]);
    const again = ed.readParagraphs(page).find((p) => p.text.includes("sleeping cat"))!;
    expect(again.text).toBe(LOREM.replace("lazy dog", "sleeping cat"));
    expect(again.bounds[0]).toBeCloseTo(72, 0);
    expect(again.bounds[1]).toBeCloseTo(300, 0);
    saved(d);
  });

  it("starts new lines at newlines, breaks a long word, and keeps one line without a width", () => {
    const d = build("");
    const ed = createTextEditor(mupdf);
    const page = (d.loadPage(0) as MuPDF.PDFPage);
    ed.addText(d, page, { at: [50, 50], width: null }, "One line that is not wrapped at all, however long it gets\nand a second", black);
    let lines = ed.readLines(page);
    expect(lines.map((l) => l.text)).toEqual(["One line that is not wrapped at all, however long it gets", "and a second"]);
    expect(lines[1].origin[1] - lines[0].origin[1]).toBeCloseTo(14.4, 1);
    expect(lines[0].bounds[0]).toBeCloseTo(50, 0);
    expect(lines[0].bounds[1]).toBeCloseTo(50, 0);

    ed.addText(d, page, { at: [50, 200], width: 60 }, "A Pneumonoultramicroscopic word", black);
    lines = ed.readLines(page).filter((l) => l.bounds[1] > 190);
    expect(lines.length).toBeGreaterThan(3);
    expect(lines[0].text).toBe("A");
    expect(lines.map((l) => l.text).join("").replace(" ", "")).toBe("APneumonoultramicroscopicword");
    for (const l of lines) expect(l.bounds[2]).toBeLessThanOrEqual(110.1);
    expect(() => ed.addText(d, page, { at: [50, 400], width: null, align: "center" }, "x", black)).toThrow("width");
    saved(d);
  });

  it("reports characters no font has", () => {
    const d = build("");
    const ed = createTextEditor(mupdf);
    const page = (d.loadPage(0) as MuPDF.PDFPage);
    expect(() => ed.addText(d, page, { at: [50, 50], width: 100 }, "Tea 茶", black)).toThrow(MISSING_GLYPHS + "茶");
    expect(ed.readLines(page)).toHaveLength(0);
  });

  const turned: [0 | 90 | 180 | 270, number, number][] = [[0, 300, 500], [90, 500, 300], [180, 300, 500], [270, 500, 300]];
  for (const [rotate, width, height] of turned) {
    it("reads upright where asked on a page turned " + rotate + " with a CropBox off the origin", () => {
      const d = build("BT /F1 12 Tf 100 300 Td (Text of the page) Tj ET", { rotate, media: [0, 0, 400, 600], crop: [50, 40, 350, 540] });
      const ed = createTextEditor(mupdf);
      const page = (d.loadPage(0) as MuPDF.PDFPage);
      expect(page.getBounds().map(Math.round)).toEqual([0, 0, width, height]);
      ed.addText(d, page, { at: [30, 20], width: 150, align: "center" }, LOREM, { ...black, size: 11 });
      const check = (p: Page) => {
        const added = ed.readParagraphs(p).find((q) => q.text === LOREM)!;
        expect(added).toBeDefined();
        expect(added.angle).toBeCloseTo(0, 3);
        expect(added.bounds[1]).toBeCloseTo(20, 0);
        expect(added.bounds[0]).toBeGreaterThanOrEqual(29.9);
        expect(added.bounds[2]).toBeLessThanOrEqual(180.1);
        expect(added.align).toBe("center");
        return added;
      };
      const added = check(page);
      if (rotate === 90) expect(matchesGolden("text-added-rotated", picture(page))).toBe(true);
      // Moved and narrowed, it is still upright and where asked.
      ed.setParagraphBox(d, page, added, { at: [100, 120], width: 120 });
      const moved = ed.readParagraphs(page).find((q) => q.text === LOREM)!;
      expect(moved.bounds[0]).toBeGreaterThanOrEqual(99.9);
      expect(moved.bounds[1]).toBeCloseTo(120, 0);
      expect(moved.bounds[2]).toBeLessThanOrEqual(220.1);
      expect(moved.lineCount).toBeGreaterThan(added.lineCount);
      expect(moved.align).toBe("center");
      expect(flat(saved(d).text[0])).toContain(LOREM);
      // The page's own text (which runs with the paper) is still there and can be moved along itself.
      const own = ed.readParagraphs(page).find((q) => q.text === "Text of the page")!;
      ed.setParagraphBox(d, page, own, { at: [own.quad[0] + 10, own.quad[1] + 10] });
      const shifted = ed.readParagraphs(page).find((q) => q.text === "Text of the page")!;
      expect(shifted.quad[0]).toBeCloseTo(own.quad[0] + 10, 1);
      expect(shifted.quad[1]).toBeCloseTo(own.quad[1] + 10, 1);
      expect(shifted.angle).toBeCloseTo(own.angle, 3);
      saved(d);
    });
  }
});

describe("moving and re-wrapping a paragraph", () => {
  it("moves a paragraph and wraps it to a new width", () => {
    const d = open("tier1.pdf");
    const ed = createTextEditor(mupdf);
    const page = (d.loadPage(0) as MuPDF.PDFPage);
    const before = ed.readParagraphs(page);
    const paragraph = before.find((p) => p.text.includes("warehouse handbook"))!;
    ed.setParagraphBox(d, page, paragraph, { at: [300, 400], width: 200 });
    const after = ed.readParagraphs(page);
    const moved = after.find((p) => p.text.includes("warehouse handbook"))!;
    expect(after).toHaveLength(before.length);
    expect(moved.text).toBe(paragraph.text);
    expect(moved.bounds[0]).toBeCloseTo(300, 1);
    expect(moved.bounds[1]).toBeCloseTo(400, 1);
    expect(moved.bounds[2]).toBeLessThanOrEqual(500.1);
    expect(moved.lineCount).toBeGreaterThan(paragraph.lineCount);
    expect(moved.pitch).toBeCloseTo(paragraph.pitch, 2);
    expect(moved.runs.map((r) => r.style)).toEqual(paragraph.runs.map((r) => r.style));
    // Nothing is left where it was, and the rest of the page is as it was.
    expect(ed.readLines(page).filter((l) => l.bounds[1] > paragraph.bounds[1] - 1 && l.bounds[3] < paragraph.bounds[3] + 1)).toHaveLength(0);
    expect(after.filter((p) => p !== moved).map((p) => p.text)).toEqual(before.filter((p) => p !== paragraph).map((p) => p.text));
    // Drawn in the document's own font.
    expect(lastContent(page)).toContain("/PdfEdO");
    expect(lastContent(page)).not.toContain("/PdfEd-");
    expect(matchesGolden("text-moved-rewrapped", picture(page))).toBe(true);
    saved(d);
  });

  it("only moves, or only wraps, when asked for one", () => {
    const d = open("tier1.pdf");
    const ed = createTextEditor(mupdf);
    const page = (d.loadPage(3) as MuPDF.PDFPage);
    const find = () => ed.readParagraphs(page).find((p) => p.text.includes("warehouse handbook"))!;
    const paragraph = find();
    const lines = paragraph.lines.map((l) => l.text);
    ed.setParagraphBox(d, page, paragraph, { at: [100, 500] });
    const moved = find();
    expect(moved.lines.map((l) => l.text)).toEqual(lines);
    expect(moved.bounds.map((v) => +v.toFixed(1))).toEqual(
      paragraph.bounds.map((v, i) => +(v + (i % 2 ? 500 - paragraph.bounds[1] : 100 - paragraph.bounds[0])).toFixed(1)),
    );
    ed.setParagraphBox(d, page, moved, { width: 500 });
    const wide = find();
    expect(wide.lineCount).toBeLessThan(moved.lineCount);
    expect(wide.bounds[0]).toBeCloseTo(100, 1);
    expect(wide.bounds[1]).toBeCloseTo(500, 1);
    expect(wide.text).toBe(paragraph.text);
    expect(() => ed.setParagraphBox(d, page, paragraph, { width: 100 })).toThrow("That text changed");
    expect(() => ed.setParagraphBox(d, page, wide, { width: 0 })).toThrow("width");
    saved(d);
  });

  it("wraps a single line of sample.pdf into a narrow box", () => {
    const d = open("sample.pdf");
    const ed = createTextEditor(mupdf);
    const page = (d.loadPage(0) as MuPDF.PDFPage);
    const paragraph = ed.readParagraphs(page).find((p) => p.text.includes("quick brown fox"))!;
    ed.setParagraphBox(d, page, paragraph, { width: 150 });
    const narrow = ed.readParagraphs(page).find((p) => p.text.includes("quick brown fox"))!;
    expect(narrow.text).toBe(paragraph.text);
    expect(narrow.lineCount).toBeGreaterThan(1);
    expect(narrow.bounds[0]).toBeCloseTo(paragraph.bounds[0], 1);
    expect(narrow.bounds[1]).toBeCloseTo(paragraph.bounds[1], 1);
    expect(narrow.bounds[2]).toBeLessThanOrEqual(paragraph.bounds[0] + 150.1);
    saved(d);
  });

  it("keeps the styles of a paragraph's runs", () => {
    const d = build(THREE_LINES);
    const ed = createTextEditor(mupdf);
    const page = (d.loadPage(0) as MuPDF.PDFPage);
    const paragraph = ed.readParagraphs(page).find((p) => p.text.startsWith("Hello"))!;
    ed.setParagraphBox(d, page, paragraph, { at: [300, 300], width: 60 });
    const moved = ed.readParagraphs(page).find((p) => p.text.startsWith("Hello"))!;
    expect(moved.text).toBe("Hello world of bold");
    expect(moved.runs.map((r) => [r.text.trim(), r.style.bold])).toEqual([["Hello wor", false], ["ld of bold", true]]);
    expect(moved.lineCount).toBeGreaterThan(1);
    saved(d);
  });
});

describe("replacing in a page", () => {
  const setUp = () => {
    const d = build(THREE_LINES);
    const ed = createTextEditor(mupdf);
    return { d, ed, page: (d.loadPage(0) as MuPDF.PDFPage) };
  };
  /** The page's lines from the top down (a rewritten line is drawn last, whatever its place). */
  const textOf = (ed: ReturnType<typeof createTextEditor>, page: Page) =>
    ed.readLines(page).sort((a, b) => a.origin[1] - b.origin[1]).map((l) => l.text);

  it("replaces every occurrence, each line once, whatever its case", () => {
    const { d, ed, page } = setUp();
    const streams = page.getObject().get("Contents").length || 1;
    expect(ed.replaceInPage(d, page, "fox", "wolf", {})).toEqual({ replaced: 7, skipped: [] });
    expect(textOf(ed, page).slice(0, 3)).toEqual([
      "The quick brown wolf jumps over the lazy dog and runs over",
      "the hill to find another wolf sleeping under the old oak",
      "tree. A wolf is a wolf, and wolfes are not wolf or wolf.",
    ]);
    // One addition to the page's content for all three lines.
    expect(lastContent(page).match(/BT/g)).toHaveLength(3);
    expect(page.getObject().get("Contents").length).toBeGreaterThan(streams);
    expect(saved(d).text[0]).not.toMatch(/fox/i);
  });

  it("follows matchCase and wholeWord as the search does", () => {
    const counts = (options: { matchCase?: boolean; wholeWord?: boolean }) => {
      const { d, ed, page } = setUp();
      const found = searchPages(d, "fox", options, 0, 1)[0].hits.length;
      const result = ed.replaceInPage(d, page, "fox", "cat", options);
      expect(result.replaced).toBe(found);
      saved(d);
      return [result.replaced, textOf(ed, page)[2]];
    };
    expect(counts({})).toEqual([7, "tree. A cat is a cat, and cates are not cat or cat."]);
    expect(counts({ matchCase: true })).toEqual([5, "tree. A cat is a cat, and cates are not Fox or FOX."]);
    expect(counts({ wholeWord: true })).toEqual([6, "tree. A cat is a cat, and foxes are not cat or cat."]);
    expect(counts({ matchCase: true, wholeWord: true })).toEqual([4, "tree. A cat is a cat, and foxes are not Fox or FOX."]);
  });

  it("keeps the style of the run a match starts in when it runs into another", () => {
    const { d, ed, page } = setUp();
    expect(ed.replaceInPage(d, page, "world", "planet", {})).toEqual({ replaced: 1, skipped: [] });
    const line = ed.readLines(page).find((l) => l.text.startsWith("Hello"))!;
    expect(line.text).toBe("Hello planet of bold");
    expect(line.runs.map((r) => [r.text.trim(), r.style.bold])).toEqual([["Hello planet", false], ["of bold", true]]);
    expect(line.origin).toEqual(ed.readLines(open0()).find((l) => l.text.startsWith("Hello"))!.origin);
    saved(d);
    function open0() {
      return build(THREE_LINES).loadPage(0);
    }
  });

  it("skips a match that runs over a line end", () => {
    const { d, ed, page } = setUp();
    const result = ed.replaceInPage(d, page, "over the", "past a", {});
    expect(result).toEqual({ replaced: 1, skipped: [{ match: "over the", reason: "The match continues on the next line." }] });
    expect(textOf(ed, page).slice(0, 2)).toEqual([
      "The quick brown fox jumps past a lazy dog and runs over",
      "the hill to find another fox sleeping under the old oak",
    ]);
    saved(d);
  });

  it("skips a replacement no font can draw, without throwing or changing the page", () => {
    const { d, ed, page } = setUp();
    const before = textOf(ed, page);
    const streams = page.getObject().get("Contents").toString();
    const result = ed.replaceInPage(d, page, "fox", "狐x", { wholeWord: true });
    expect(result.replaced).toBe(0);
    expect(result.skipped).toHaveLength(6);
    expect(result.skipped[0].match).toBe("fox");
    expect(result.skipped[0].reason).toContain("狐");
    expect(result.skipped[0].reason).not.toContain("x");
    expect(textOf(ed, page)).toEqual(before);
    expect(page.getObject().get("Contents").toString()).toBe(streams);
    saved(d);
  });

  it("counts occurrences as searchPages does, for replacing just one of them", () => {
    const hits = searchPages(build(THREE_LINES), "over", {}, 0, 1)[0].hits;
    // "over" twice in the first line; "over the" has one within a line and one over its end.
    expect(hits).toHaveLength(2);
    const phrase = searchPages(build(THREE_LINES), "over the", {}, 0, 1)[0].hits;
    expect(phrase.map((h) => h.quads.length)).toEqual([1, 2]);

    const all = searchPages(build(THREE_LINES), "fox", {}, 0, 1)[0].hits;
    expect(all).toHaveLength(7);
    for (let n = 0; n < all.length; n++) {
      const { d, ed, page } = setUp();
      expect(ed.replaceInPage(d, page, "fox", "@@", {}, { only: n })).toEqual({ replaced: 1, skipped: [] });
      // The n-th hit of the search is the one that went: the others are found as before.
      const left = searchPages(d, "fox", {}, 0, 1)[0].hits;
      const corner = (h: { quads: number[][] }) => h.quads[0].slice(0, 2).map((v) => Math.round(v)).join();
      // (Compared by line: what follows the change on its line has shifted along.)
      const row = (h: { quads: number[][] }) => Math.round(h.quads[0][1]);
      expect(left.map(row).sort()).toEqual(all.filter((_, i) => i !== n).map(row).sort());
      const marked = searchPages(d, "@@", {}, 0, 1)[0].hits;
      expect(marked).toHaveLength(1);
      expect(corner(marked[0])).toBe(corner(all[n]));
    }
    for (let n = 0; n < phrase.length; n++) {
      const { d, ed, page } = setUp();
      const result = ed.replaceInPage(d, page, "over the", "past a", {}, { only: n });
      expect(result).toEqual(n === 0
        ? { replaced: 1, skipped: [] }
        : { replaced: 0, skipped: [{ match: "over the", reason: "The match continues on the next line." }] });
      // A skipped one leaves the page as it was.
      if (n === 1) expect(searchPages(d, "over the", {}, 0, 1)[0].hits).toHaveLength(2);
    }
    const { d, ed, page } = setUp();
    expect(ed.replaceInPage(d, page, "fox", "cat", {}, { only: 7 })).toEqual({ replaced: 0, skipped: [] });
    expect(ed.replaceInPage(d, page, "fox", "cat", {}, { limit: 3 })).toEqual({ replaced: 3, skipped: [] });
    expect(searchPages(d, "fox", {}, 0, 1)[0].hits).toHaveLength(4);
    expect(textOf(ed, page)[2]).toBe("tree. A cat is a fox, and foxes are not Fox or FOX.");
  });

  it("replaces in the fixtures", () => {
    const sample = open("sample.pdf");
    const ed = createTextEditor(mupdf);
    for (let i = 0; i < sample.countPages(); i++) {
      const page = (sample.loadPage(i) as MuPDF.PDFPage);
      expect(ed.replaceInPage(sample, page, "FOX", "cat", {}, {}, i)).toEqual({ replaced: 1, skipped: [] });
      expect(ed.replaceInPage(sample, page, "sample page", "Leaf", { matchCase: true })).toEqual({ replaced: 0, skipped: [] });
      expect(ed.replaceInPage(sample, page, "Sample page", "Leaf", { matchCase: true }).replaced).toBe(1);
    }
    const text = saved(sample).text;
    expect(text[0]).toContain("The quick brown cat jumps");
    expect(text[5]).toContain("Leaf 6");

    const tier = open("tier1.pdf");
    const other = createTextEditor(mupdf);
    const page = (tier.loadPage(0) as MuPDF.PDFPage);
    const paragraph = other.readParagraphs(page).find((p) => p.text.includes("warehouse handbook"))!;
    const found = searchPages(tier, "e", {}, 0, 1)[0].hits.length;
    const result = other.replaceInPage(tier, page, "e", "E", {});
    expect(result.replaced + result.skipped.length).toBe(found);
    expect(result.skipped).toEqual([]);
    const after = other.readParagraphs(page).find((p) => p.text.includes("warEhousE handbook"))!;
    expect(after.text).toBe(paragraph.text.replaceAll("e", "E"));
    expect(after.lineCount).toBe(paragraph.lineCount);
    expect(after.runs.map((r) => r.style)).toEqual(paragraph.runs.map((r) => r.style));
    expect(flat(saved(tier).text[0])).not.toMatch(/e/);
  });

  it("replaces through a full page of text in reasonable time", () => {
    const words = LOREM.split(" ");
    const rows = Array.from({ length: 50 }, (_, i) =>
      Array.from({ length: 14 }, (_, j) => words[(i * 5 + j * 3) % words.length]).join(" "));
    const content = "BT /F1 10 Tf 14 TL 50 760 Td\n" + rows.map((row) => "(" + row + ") Tj T*").join("\n") + "\nET";
    const times: number[] = [];
    let replaced = 0;
    for (let round = 0; round < 3; round++) {
      const d = build(content);
      const ed = createTextEditor(mupdf);
      const page = (d.loadPage(0) as MuPDF.PDFPage);
      const expected = searchPages(d, "the", { wholeWord: true }, 0, 1)[0].hits.filter((h) => h.quads.length === 1).length;
      const start = performance.now();
      const result = ed.replaceInPage(d, page, "the", "every", { wholeWord: true });
      times.push(performance.now() - start);
      replaced = result.replaced;
      expect(result.replaced).toBe(expected);
      expect(ed.readLines(page)).toHaveLength(50);
      expect(searchPages(d, "the", { wholeWord: true }, 0, 1).flatMap((p) => p.hits).filter((h) => h.quads.length === 1)).toHaveLength(0);
      if (round === 2) saved(d);
    }
    console.log("replaceInPage on 50 lines, " + replaced + " replacements: " + times.map((t) => t.toFixed(0) + " ms").join(", ") + " (each on a fresh editor, so with the font probed)");
    expect(Math.min(...times)).toBeLessThan(3000);
  });
});
