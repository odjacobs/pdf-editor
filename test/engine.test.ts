import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { PASSWORD_REQUIRED, type AnnotSpec, type Quad } from "../src/engine/types";
import { fixture, matchesGolden, mupdf, openFixture, validatePdf } from "./helpers";

/** The page numbers written on the sample's pages, in their current order. */
const order = (text: string[]) => text.map((t) => Number(/Sample page (\d+)/.exec(t)?.[1]));

it("keeps two identical annotations apart when saving", () => {
  const { engine } = openFixture("sample.pdf");
  const ink: AnnotSpec = { type: "Ink", strokes: [[[100, 100], [150, 150]]], color: [1, 0, 0], width: 2 };
  engine.addAnnotation(0, ink);
  engine.addAnnotation(0, ink);
  const saved = mupdf.Document.openDocument(engine.save().bytes!, "application/pdf").asPDF()!;
  const annots = saved.findPage(0).get("Annots");
  const listed = Array.from({ length: annots.length }, (_, i) => annots.get(i).toString());
  expect(listed).toHaveLength(2);
  expect(new Set(listed).size).toBe(2);
});

describe("opening and rendering", () => {
  it("reports the pages of a document", () => {
    const { info } = openFixture("sample.pdf");
    expect(info.pages).toHaveLength(6);
    expect(info.pages[0]).toEqual({ width: 612, height: 792 });
    expect(info).toMatchObject({ canUndo: false, canRedo: false, dirty: false });
  });

  it("draws a page the same as before", () => {
    const { engine } = openFixture("sample.pdf");
    const result = engine.renderPage(0, 1);
    expect([result.width, result.height]).toEqual([612, 792]);
    expect(matchesGolden("sample-page-1", result)).toBe(true);
  });

  it("rejects a file that is not a PDF", () => {
    expect(() => createEngine(mupdf).open(new TextEncoder().encode("not a pdf"))).toThrow();
  });

  it("asks for the password of an encrypted file", () => {
    const plain = mupdf.Document.openDocument(fixture("sample.pdf"), "application/pdf").asPDF()!;
    const locked = plain.saveToBuffer("encrypt=aes-256,user-password=open,owner-password=own").asUint8Array().slice();
    const engine = createEngine(mupdf);
    expect(() => engine.open(locked)).toThrow(PASSWORD_REQUIRED);
    expect(() => engine.open(locked, "wrong")).toThrow(PASSWORD_REQUIRED);
    expect(engine.open(locked, "open").pages).toHaveLength(6);
    engine.addAnnotation(0, { type: "Text", at: [100, 100], text: "note", color: [1, 1, 0] });
    const saved = engine.save();
    expect(saved.info.dirty).toBe(false);
    // Still encrypted: it cannot be read without the password.
    expect(() => validatePdf(saved.bytes!)).toThrow();
    expect(validatePdf(saved.bytes!, "open").pages).toBe(6);
    // The history survives the save, encrypted or not.
    expect(engine.undo()).toMatchObject({ canUndo: false, dirty: true });
  });
});

describe("page tools", () => {
  it("rotates, deletes, moves, inserts and extracts pages", () => {
    const { engine } = openFixture("sample.pdf");
    expect(engine.rotatePages([0], 90).pages[0]).toEqual({ width: 792, height: 612 });
    expect(engine.deletePages([1, 2]).pages).toHaveLength(4);
    expect(order(validatePdf(engine.save().bytes!).text)).toEqual([1, 4, 5, 6]);
    engine.movePages([3], 0);
    expect(order(validatePdf(engine.save().bytes!).text)).toEqual([6, 1, 4, 5]);
    expect(engine.insertPdf(fixture("form.pdf"), 1).pages).toHaveLength(5);
    const extracted = validatePdf(engine.extractPages([0, 2]));
    expect(order(extracted.text)).toEqual([6, 1]);
    expect(() => engine.deletePages([0, 1, 2, 3, 4])).toThrow("You cannot delete all the pages");
    expect(() => engine.rotatePages([9], 90)).toThrow("out of range");
  });

  it("undoes and redoes page edits", () => {
    const { engine } = openFixture("sample.pdf");
    engine.deletePages([0]);
    expect(engine.undo().pages).toHaveLength(6);
    expect(engine.redo()).toMatchObject({ canUndo: true, canRedo: false, dirty: true });
    expect(engine.redo().pages).toHaveLength(5);
  });
});

describe("annotations", () => {
  const quad: Quad = [72, 100, 300, 100, 72, 115, 300, 115];
  const specs: AnnotSpec[] = [
    { type: "Highlight", quads: [quad], color: [1, 0.9, 0] },
    { type: "Underline", quads: [quad], color: [0, 0, 1] },
    { type: "StrikeOut", quads: [quad], color: [1, 0, 0] },
    { type: "Ink", strokes: [[[100, 200], [150, 250], [200, 200]]], color: [1, 0, 0], width: 2 },
    { type: "Square", rect: [100, 300, 200, 350], color: [0, 0.5, 0], width: 2 },
    { type: "Circle", rect: [250, 300, 350, 350], color: [0, 0.5, 0], width: 2 },
    { type: "Line", from: [100, 400], to: [300, 420], color: [0, 0, 0], width: 1, arrow: true },
    { type: "FreeText", rect: [100, 450, 300, 480], text: "A text box", color: [0, 0, 0], fontSize: 12 },
    { type: "Text", at: [400, 100], text: "A note", color: [1, 1, 0] },
  ];

  it("adds every kind and keeps them through a save", () => {
    const { engine } = openFixture("sample.pdf");
    for (const spec of specs) engine.addAnnotation(0, spec);
    const annots = engine.getAnnotations(0);
    expect(annots.map((a) => a.type)).toEqual(specs.map((s) => s.type));
    expect(matchesGolden("sample-annotated", engine.renderPage(0, 1))).toBe(true);

    const saved = engine.save().bytes!;
    validatePdf(saved);
    const again = createEngine(mupdf);
    again.open(saved);
    expect(again.getAnnotations(0).map((a) => a.type)).toEqual(specs.map((s) => s.type));
    expect(again.getAnnotations(0).find((a) => a.type === "FreeText")?.contents).toBe("A text box");
  });

  it("moves, resizes, edits and deletes one", () => {
    const { engine } = openFixture("sample.pdf");
    engine.addAnnotation(0, specs[4]);
    const [square] = engine.getAnnotations(0);
    engine.moveAnnotation(0, square.id, 10, 20);
    engine.resizeAnnotation(0, square.id, 2, 1);
    engine.updateAnnotation(0, square.id, { color: [0, 0, 1] });
    const [moved] = engine.getAnnotations(0);
    expect(moved.id).toBe(square.id);
    // Bounds include the border, which does not scale, so allow for its width.
    const [before, after] = [square, moved].map((a) => a.bounds[2] - a.bounds[0]);
    expect(Math.abs(after - before * 2)).toBeLessThan(5);
    expect(moved.bounds[1]).toBeCloseTo(square.bounds[1] + 20, 0);
    expect(moved.color).toEqual([0, 0, 1]);
    // The id survives undo and redo, so the UI can keep its selection.
    engine.undo();
    engine.redo();
    expect(engine.getAnnotations(0)[0].id).toBe(square.id);
    engine.deleteAnnotation(0, square.id);
    expect(engine.getAnnotations(0)).toHaveLength(0);
    expect(() => engine.deleteAnnotation(0, square.id)).toThrow("no longer exists");
  });

  it("flattens annotations into the page", () => {
    const { engine } = openFixture("sample.pdf");
    engine.addAnnotation(0, specs[7]);
    engine.flatten();
    expect(engine.getAnnotations(0)).toHaveLength(0);
    expect(validatePdf(engine.save().bytes!).text[0]).toContain("A text box");
  });

  it("keeps a changed object's stream when the stream is only in the file", () => {
    // Flattening changes the text box's appearance object, whose drawing
    // commands were written by an earlier edit and are no longer in memory.
    const { engine } = openFixture("sample.pdf");
    engine.addAnnotation(0, specs[7]);
    engine.flatten();
    expect(engine.selectText(0, [0, 0], [612, 792]).text).toContain("A text box");
    engine.undo();
    expect(engine.getAnnotations(0)).toHaveLength(1);
  });
});

describe("forms", () => {
  it("fills in fields and keeps the values through a save", () => {
    const { engine } = openFixture("form.pdf");
    const fields = engine.getFields(0);
    const text = fields.find((f) => f.kind === "text" && !f.readOnly)!;
    const box = fields.find((f) => f.kind === "checkbox")!;
    const locked = fields.find((f) => f.readOnly)!;
    engine.setFieldValue(0, text.id, "Ada Lovelace");
    engine.toggleField(0, box.id);
    expect(() => engine.setFieldValue(0, locked.id, "x")).toThrow("read-only");

    const saved = engine.save().bytes!;
    validatePdf(saved);
    const again = createEngine(mupdf);
    again.open(saved);
    const reread = again.getFields(0);
    expect(reread.find((f) => f.name === text.name)?.value).toBe("Ada Lovelace");
    expect(reread.find((f) => f.name === box.name)?.on).toBe(!box.on);
  });
});

describe("page text", () => {
  it("selects text between two points", () => {
    const { engine } = openFixture("sample.pdf");
    const selection = engine.selectText(0, [0, 0], [612, 792]);
    expect(selection.text).toContain("Sample page 1");
    expect(selection.quads.length).toBeGreaterThan(0);
  });

  it("replaces a line of text", () => {
    const { engine } = openFixture("sample.pdf");
    const line = engine.getTextLines(0).find((l) => l.text.includes("quick brown fox"))!;
    expect(line).toBeDefined();
    engine.replaceTextLine(0, line, [{ text: "A slow green turtle", run: 0 }]);
    const text = validatePdf(engine.save().bytes!).text[0];
    expect(text).toContain("A slow green turtle");
    expect(text).not.toContain("quick brown fox");
    expect(engine.undo().canRedo).toBe(true);
    expect(engine.selectText(0, [0, 0], [612, 792]).text).toContain("quick brown fox");
  });

  // A font the system supplies, under whatever name its file has: on some systems that has spaces and letters outside ASCII.
  const systemFont = ["C:\\Windows\\Fonts\\arial.ttf", "/System/Library/Fonts/Supplemental/Arial.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"].find((file) => fs.existsSync(file));
  it.skipIf(!systemFont)("sets text in a supplied font whose file name has spaces", () => {
    const { engine } = openFixture("sample.pdf");
    const line = engine.getTextLines(0).find((l) => l.text.includes("quick brown fox"))!;
    engine.addFallbackFont("Some Font ゴシック W3.ttf", new Uint8Array(fs.readFileSync(systemFont!)), 0);
    // Signs the standard fonts lack, so that the supplied font is the one used.
    engine.replaceTextLine(0, line, [{ text: "₪₫ ₪₫", run: 0 }]);
    expect(validatePdf(engine.save().bytes!).text[0]).toContain("₪₫ ₪₫");
  });

  it("rewrites a paragraph", () => {
    const { engine } = openFixture("sample.pdf");
    const paragraph = engine.getParagraphs(0).find((p) => p.text.includes("quick brown fox"))!;
    engine.replaceParagraph(0, paragraph, [{ text: "One two three four five six seven eight nine ten.", run: 0 }]);
    expect(validatePdf(engine.save().bytes!).text[0].replace(/\s+/g, " ")).toContain("One two three");
  });
});

describe("saving", () => {
  it("clears the unsaved mark and keeps the undo history", () => {
    const { engine } = openFixture("sample.pdf");
    engine.rotatePages([0], 90);
    expect(engine.save().info).toMatchObject({ dirty: false, canUndo: true });
    expect(engine.undo().dirty).toBe(true);
    expect(engine.redo().dirty).toBe(false);
  });

  it("leaves no trace of deleted pages in the file", () => {
    const { engine } = openFixture("sample.pdf");
    engine.deletePages([5]);
    const saved = engine.save().bytes!;
    expect(validatePdf(saved).text.join("")).not.toContain("Sample page 6");
    const raw = mupdf.Document.openDocument(saved, "application/pdf").asPDF()!;
    let found = false;
    for (let i = 1; i < raw.countObjects(); i++) {
      const obj = raw.newIndirect(i);
      if (obj.isStream() && obj.readStream().asString().includes("Sample page 6")) found = true;
    }
    expect(found).toBe(false);
  });
});
