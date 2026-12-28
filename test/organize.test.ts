/// Page organizing: blank pages, merging, replacing, cropping and resizing,
/// page numbering and splitting. Every change is saved, reopened and checked.
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { links, outline, type OutlineNode } from "../src/engine/navigation";
import {
  appendDocument,
  cropPages,
  extractPart,
  insertBlankPages,
  labelRanges,
  pageBoxes,
  pageLabel,
  pageLabels,
  replacePages,
  resizePages,
  setLabelRanges,
  splitPlan,
} from "../src/engine/organize";
import type { LabelRange, Margins } from "../src/engine/organize-types";
import { matchesGolden, mupdf, validatePdf } from "./helpers";

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = ReturnType<Doc["newNull"]>;
type Box = [number, number, number, number];

const LETTER: Box = [0, 0, 612, 792];

// ---- Building documents ----------------------------------------------------

const root = (doc: Doc) => doc.getTrailer().get("Root");

/** Pages reading "<tag>1", "<tag>2"... with a coloured block in the box's top-left corner. */
function build(tag: string, count: number, box: Box = LETTER, rotate: 0 | 90 | 180 | 270 = 0): Doc {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
  const [x0, , , y1] = box;
  for (let i = 0; i < count; i++) {
    const content = `0.8 0.2 0.2 rg ${x0 + 10} ${y1 - 60} 120 50 re f 0 g BT /F1 24 Tf ${x0 + 40} ${y1 - 100} Td (${tag}${i + 1}) Tj ET`;
    doc.insertPage(-1, doc.addPage(box, rotate, { Font: { F1: font } }, content));
  }
  return doc;
}

/** Move an attribute from every page up to the page tree's root, so that pages inherit it. */
function inherit(doc: Doc, ...keys: string[]) {
  const pages = root(doc).get("Pages");
  for (const key of keys) {
    pages.put(key, doc.findPage(0).get(key));
    for (let i = 0; i < doc.countPages(); i++) doc.findPage(i).delete(key);
  }
}

function dest(doc: Doc, page: number, ...rest: (string | number)[]): Obj {
  const array = doc.newArray();
  array.push(doc.findPage(page));
  const [kind = "Fit", ...values] = rest;
  array.push(doc.newName(String(kind)));
  for (const v of values) array.push(v);
  return array;
}

function addAnnot(doc: Doc, page: number, entries: Record<string, unknown>): Obj {
  const object = doc.findPage(page);
  if (!object.get("Annots").isArray()) object.put("Annots", doc.newArray());
  const annot = doc.addObject({ Type: doc.newName("Annot"), P: object, ...entries });
  object.get("Annots").push(annot);
  return annot;
}

const addLink = (doc: Doc, page: number, entries: Record<string, unknown>, rect: Box = [100, 600, 250, 700]) =>
  addAnnot(doc, page, { Subtype: doc.newName("Link"), Rect: rect, ...entries });

const addSquare = (doc: Doc, page: number, rect: Box = [100, 100, 200, 200]) =>
  addAnnot(doc, page, { Subtype: doc.newName("Square"), Rect: rect, C: [0, 0, 1], BS: { W: 4 } });

function addTextField(doc: Doc, page: number, name: string, value: string) {
  const field = addAnnot(doc, page, {
    Subtype: doc.newName("Widget"),
    FT: doc.newName("Tx"),
    T: doc.newString(name),
    V: doc.newString(value),
    Rect: [100, 300, 300, 330],
    DA: doc.newString("/Helv 12 Tf 0 g"),
  });
  if (!root(doc).get("AcroForm").isDictionary()) {
    const helv = doc.addSimpleFont(new mupdf.Font("Helvetica"));
    root(doc).put("AcroForm", { Fields: [], DR: { Font: { Helv: helv } } });
  }
  root(doc).get("AcroForm", "Fields").push(field);
}

type Item = { title: string; page?: number; children?: Item[] };

function setOutline(doc: Doc, items: Item[]) {
  const top = doc.addObject({ Type: doc.newName("Outlines") });
  root(doc).put("Outlines", top);
  const add = (parent: Obj, list: Item[]) => {
    const objects = list.map((item) => {
      const object = doc.addObject({ Title: doc.newString(item.title), Parent: parent });
      if (item.page !== undefined) object.put("Dest", dest(doc, item.page));
      return object;
    });
    objects.forEach((object, i) => {
      if (i) object.put("Prev", objects[i - 1]);
      if (i + 1 < objects.length) object.put("Next", objects[i + 1]);
      const children = list[i].children;
      if (children?.length) {
        object.put("Count", -children.length);
        add(object, children);
      }
    });
    parent.put("First", objects[0]);
    parent.put("Last", objects[objects.length - 1]);
  };
  add(top, items);
  top.put("Count", items.length);
}

// ---- Looking at results ----------------------------------------------------

const open = (bytes: Uint8Array) => mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;

/** Save, check the file with qpdf, and open it again. */
function reopen(doc: Doc, options = "garbage=4,compress=yes"): Doc {
  const bytes = doc.saveToBuffer(options).asUint8Array().slice();
  validatePdf(bytes);
  return open(bytes);
}

const texts = (doc: Doc) =>
  Array.from({ length: doc.countPages() }, (_, i) => doc.loadPage(i).toStructuredText("").asText().trim());

const tree = (nodes: OutlineNode[]): unknown[] =>
  nodes.map((n) => (n.children.length ? [n.title, n.page, tree(n.children)] : [n.title, n.page]));

const annots = (doc: Doc, page: number): Obj[] => {
  const list = doc.findPage(page).get("Annots");
  return Array.from({ length: list.length }, (_, i) => list.get(i));
};

const subtypes = (doc: Doc, page: number) => annots(doc, page).map((a) => a.get("Subtype").asName());
const rectOf = (object: Obj) => [0, 1, 2, 3].map((i) => object.get("Rect").get(i).asNumber());

const fieldValues = (doc: Doc) => {
  const found: [string, string][] = [];
  for (let i = 0; i < doc.countPages(); i++) {
    for (const w of doc.loadPage(i).getWidgets()) found.push([w.getName(), w.getValue()]);
  }
  return found;
};

function render(doc: Doc, page = 0, scale = 0.5) {
  const engine = createEngine(mupdf);
  engine.open(doc.saveToBuffer("").asUint8Array().slice());
  return engine.renderPage(page, scale);
}

// ---- Tests -----------------------------------------------------------------

describe("insertBlankPages", () => {
  it("puts empty pages of the given size where asked", () => {
    const doc = build("A", 2);
    insertBlankPages(doc, 1, 2, { width: 200, height: 300 });
    insertBlankPages(doc, 4, 1, { width: 50, height: 60 });
    const out = reopen(doc);
    expect(texts(out)).toEqual(["A1", "", "", "A2", ""]);
    expect(pageBoxes(out, 1).media).toEqual({ width: 200, height: 300 });
    expect(pageBoxes(out, 4).media).toEqual({ width: 50, height: 60 });
  });

  it("is not rotated or cropped by what the page tree hands down", () => {
    const doc = build("A", 1, LETTER, 90);
    doc.findPage(0).put("CropBox", [0, 0, 100, 100]);
    inherit(doc, "Rotate", "CropBox", "MediaBox", "Resources");
    insertBlankPages(doc, 0, 1, { width: 400, height: 500 });
    const out = reopen(doc);
    expect(pageBoxes(out, 0)).toEqual({ media: { width: 400, height: 500 }, crop: { left: 0, top: 0, right: 0, bottom: 0 } });
    expect(out.loadPage(0).getBounds()).toEqual([0, 0, 400, 500]);
  });

  it("refuses bad input without changing anything", () => {
    const doc = build("A", 2);
    expect(() => insertBlankPages(doc, 3, 1, { width: 10, height: 10 })).toThrow("out of range");
    expect(() => insertBlankPages(doc, 0, 0, { width: 10, height: 10 })).toThrow();
    expect(() => insertBlankPages(doc, 0, 1, { width: 0.5, height: 10 })).toThrow("14,400");
    expect(() => insertBlankPages(doc, 0, 1, { width: 10, height: 14401 })).toThrow("14,400");
    expect(doc.countPages()).toBe(2);
  });
});

/** Three pages with links to later pages by array, by name and by action, a comment with a reply, a field and bookmarks. */
function linked(tag: string): Doc {
  const doc = build(tag, 3);
  addLink(doc, 0, { Dest: dest(doc, 2) });
  addLink(doc, 0, { Dest: doc.newString("end") }, [100, 500, 250, 550]);
  addLink(doc, 0, { A: { S: doc.newName("GoTo"), D: dest(doc, 1) } }, [100, 400, 250, 450]);
  root(doc).put("Names", { Dests: { Names: [doc.newString("end"), dest(doc, 2)] } });
  const note = addSquare(doc, 1);
  const reply = addAnnot(doc, 1, { Subtype: doc.newName("Text"), Rect: [100, 100, 120, 120], IRT: note, Contents: doc.newString("yes") });
  const popup = addAnnot(doc, 1, { Subtype: doc.newName("Popup"), Rect: [300, 100, 400, 200], Parent: reply });
  reply.put("Popup", popup);
  addTextField(doc, 2, "name", tag);
  setOutline(doc, [{ title: `${tag} start`, page: 0, children: [{ title: `${tag} end`, page: 2 }] }]);
  return doc;
}

describe("appendDocument", () => {
  it("merges three files with working links, comments, fields and bookmarks", () => {
    const doc = linked("A");
    expect(appendDocument(doc, linked("B"), 3, { bookmarks: true, name: "Second" })).toBe(3);
    expect(appendDocument(doc, linked("C"), 6, { bookmarks: true })).toBe(3);
    const out = reopen(doc);
    expect(texts(out)).toEqual(["A1", "A2", "A3", "B1", "B2", "B3", "C1", "C2", "C3"]);
    for (const first of [0, 3, 6]) {
      expect(links(out, first).map((l) => l.page)).toEqual([first + 2, first + 2, first + 1]);
      expect(subtypes(out, first + 1)).toEqual(["Square", "Text", "Popup"]);
      const [square, reply, popup] = annots(out, first + 1);
      expect(reply.get("IRT").asIndirect()).toBe(square.asIndirect());
      expect(reply.get("Popup").asIndirect()).toBe(popup.asIndirect());
      expect(popup.get("Parent").asIndirect()).toBe(reply.asIndirect());
      expect(reply.get("P").asIndirect()).toBe(out.findPage(first + 1).asIndirect());
    }
    expect(tree(outline(out))).toEqual([
      ["A start", 0, [["A end", 2]]],
      ["Second", 3, [["B start", 3, [["B end", 5]]]]],
      ["C start", 6, [["C end", 8]]],
    ]);
    // Fields of the same name stay separate fields.
    expect(fieldValues(out)).toEqual([["name", "A"], ["name_2", "B"], ["name_3", "C"]]);
    expect(root(out).get("AcroForm", "Fields").length).toBe(3);
  });

  it("copies no page of the source beyond those it adds", () => {
    const doc = build("A", 1);
    appendDocument(doc, linked("B"), 1, { bookmarks: true });
    const out = reopen(doc, "");
    let pages = 0;
    for (let i = 1; i < out.countObjects(); i++) {
      const object = out.newIndirect(i).resolve();
      if (object.isDictionary() && object.get("Type").isName() && object.get("Type").asName() === "Page") pages++;
    }
    expect(pages).toBe(4);
  });

  it("inserts in the middle, keeping what pages inherited", () => {
    const doc = build("A", 2, [0, 0, 300, 300], 180);
    doc.findPage(0).put("CropBox", [0, 0, 250, 250]);
    inherit(doc, "Rotate", "CropBox", "Resources", "MediaBox");
    const source = build("B", 2, [50, 50, 450, 650], 90);
    inherit(source, "Rotate", "Resources", "MediaBox");
    appendDocument(doc, source, 1, { bookmarks: false });
    const upright = build("C", 1);
    appendDocument(doc, upright, 1, { bookmarks: false });
    const out = reopen(doc);
    expect(texts(out)).toEqual(["A1", "C1", "B1", "B2", "A2"]);
    expect(out.loadPage(1).getBounds()).toEqual([0, 0, 612, 792]);
    expect(out.loadPage(2).getBounds()).toEqual([0, 0, 600, 400]);
  });

  it("renames a form font that clashes, and writes it into the fields' appearance", () => {
    const doc = build("A", 1);
    addTextField(doc, 0, "a", "1");
    const source = build("B", 1);
    addTextField(source, 0, "b", "2");
    root(source).get("AcroForm", "DR", "Font").put("Helv", source.addSimpleFont(new mupdf.Font("Courier")));
    appendDocument(doc, source, 1, { bookmarks: false });
    const out = reopen(doc);
    expect(annots(out, 1)[0].get("DA").asString()).toBe("/Helv_2 12 Tf 0 g");
    expect(root(out).get("AcroForm", "DR", "Font", "Helv_2", "BaseFont").asName()).toBe("Courier");
  });

  it("rebuilds a field with widgets on several pages", () => {
    const source = build("B", 2);
    const parent = source.addObject({ FT: source.newName("Tx"), T: source.newString("both"), V: source.newString("x"), Kids: [] });
    for (const page of [0, 1]) {
      const widget = addAnnot(source, page, { Subtype: source.newName("Widget"), Rect: [10, 10, 100, 30], Parent: parent });
      parent.get("Kids").push(widget);
    }
    root(source).put("AcroForm", { Fields: [parent] });
    const doc = build("A", 1);
    appendDocument(doc, source, 1, { bookmarks: false });
    const out = reopen(doc);
    const fields = root(out).get("AcroForm", "Fields");
    expect(fields.length).toBe(1);
    expect(fields.get(0).get("Kids").length).toBe(2);
    expect(fieldValues(out)).toEqual([["both", "x"], ["both", "x"]]);
  });

  it("lists the added file's layers, leaving hidden ones hidden", () => {
    const source = build("B", 1);
    const layer = source.addObject({ Type: source.newName("OCG"), Name: source.newString("secret") });
    root(source).put("OCProperties", { OCGs: [layer], D: { OFF: [layer] } });
    source.findPage(0).get("Resources").put("Properties", { L: layer });
    source.findPage(0).put("Contents", source.addStream("/OC /L BDC 0 0 1 rg 0 0 612 792 re f EMC", {}));
    const doc = build("A", 1);
    appendDocument(doc, source, 1, { bookmarks: false });
    const out = reopen(doc);
    expect(out.countLayers()).toBe(1);
    expect(out.isLayerVisible(0)).toBe(false);
    const pixels = new Uint8Array(render(out, 1).pixels!);
    expect([pixels[0], pixels[1], pixels[2]]).toEqual([255, 255, 255]);
  });

  it("works on a document saved incrementally, as the engine saves edits", () => {
    const doc = open(linked("A").saveToBuffer("").asUint8Array().slice());
    appendDocument(doc, linked("B"), 0, { bookmarks: true });
    const bytes = doc.saveToBuffer("incremental").asUint8Array().slice();
    validatePdf(bytes);
    expect(texts(open(bytes))).toEqual(["B1", "B2", "B3", "A1", "A2", "A3"]);
  });

  it("refuses a bad position", () => {
    const doc = build("A", 1);
    expect(() => appendDocument(doc, build("B", 1), 2, { bookmarks: true })).toThrow("out of range");
    expect(() => appendDocument(doc, doc, 0, { bookmarks: true })).toThrow();
    expect(doc.countPages()).toBe(1);
  });
});

describe("replacePages", () => {
  it("swaps the look of a page while bookmarks, links and comments stay", () => {
    const doc = linked("A");
    const source = build("B", 2, [0, 0, 400, 500], 90);
    inherit(source, "Rotate", "Resources", "MediaBox");
    addSquare(source, 0, [10, 10, 50, 50]);
    addLink(source, 0, { Dest: dest(source, 1) });
    addTextField(source, 0, "incoming", "no");
    replacePages(doc, 1, 2, source, 0);
    const out = reopen(doc);
    expect(texts(out)).toEqual(["A1", "B1", "B2"]);
    expect(out.loadPage(1).getBounds()).toEqual([0, 0, 500, 400]);
    expect(links(out, 0).map((l) => l.page)).toEqual([2, 2, 1]);
    expect(tree(outline(out))).toEqual([["A start", 0, [["A end", 2]]]]);
    // The old page's comments, plus the incoming square; not the incoming link or field.
    expect(subtypes(out, 1)).toEqual(["Square", "Text", "Popup", "Square"]);
    expect(subtypes(out, 2)).toEqual(["Widget"]);
    expect(fieldValues(out)).toEqual([["name", "A"]]);
  });

  it("keeps comments at the same distance from the lower-left corner when the new page starts elsewhere", () => {
    const doc = build("A", 1);
    addSquare(doc, 0, [100, 100, 200, 200]);
    replacePages(doc, 0, 1, build("B", 1, [50, 70, 650, 850]), 0);
    expect(rectOf(annots(reopen(doc), 0)[0])).toEqual([150, 170, 250, 270]);
  });

  it("refuses runs that do not fit", () => {
    const doc = build("A", 2);
    expect(() => replacePages(doc, 1, 2, build("B", 3), 0)).toThrow("out of range");
    expect(() => replacePages(doc, 0, 2, build("B", 1), 0)).toThrow("out of range");
    expect(texts(doc)).toEqual(["A1", "A2"]);
  });
});

describe("cropPages and pageBoxes", () => {
  const margins: Margins = { left: 10, top: 20, right: 30, bottom: 40 };

  it.each([0, 90, 180, 270] as const)("trims the edges the reader sees on a page rotated %i", (rotate) => {
    const doc = build("A", 1, [100, 200, 500, 800], rotate);
    inherit(doc, "Rotate", "MediaBox");
    const sideways = rotate % 180 !== 0;
    const [w, h] = sideways ? [600, 400] : [400, 600];
    const whole = render(doc, 0, 1);
    cropPages(doc, [0], margins);
    const out = reopen(doc);
    expect(pageBoxes(out, 0)).toEqual({ media: { width: w, height: h }, crop: margins });
    const part = render(out, 0, 1);
    expect([part.width, part.height]).toEqual([w - 40, h - 60]);
    // The cropped picture is exactly that part of the whole one.
    const [a, b] = [new Uint8Array(whole.pixels!), new Uint8Array(part.pixels!)];
    let differ = 0;
    for (let y = 0; y < part.height; y++) {
      for (let x = 0; x < part.width; x++) {
        if (Math.abs(a[((y + 20) * whole.width + x + 10) * 4 + 1] - b[(y * part.width + x) * 4 + 1]) > 40) differ++;
      }
    }
    expect(differ).toBeLessThan(part.width * part.height * 0.001);
    cropPages(out, [0], { left: 0, top: 0, right: 0, bottom: 0 });
    expect(out.findPage(0).get("CropBox").isNull()).toBe(true);
    reopen(out);
  });

  it("looks as expected", () => {
    const doc = build("A", 1, LETTER, 90);
    cropPages(doc, [0], { left: 392, top: 0, right: 0, bottom: 300 });
    expect(matchesGolden("organize-cropped", render(doc))).toBe(true);
  });

  it("removes a crop that is inherited", () => {
    const doc = build("A", 2);
    doc.findPage(0).put("CropBox", [0, 0, 100, 100]);
    inherit(doc, "CropBox");
    cropPages(doc, [1], { left: 0, top: 0, right: 0, bottom: 0 });
    const out = reopen(doc);
    expect(out.loadPage(0).getBounds()).toEqual([0, 0, 100, 100]);
    expect(out.loadPage(1).getBounds()).toEqual([0, 0, 612, 792]);
  });

  it("checks every page before changing any", () => {
    const doc = build("A", 1);
    appendDocument(doc, build("B", 1, [0, 0, 100, 100]), 1, { bookmarks: false });
    expect(() => cropPages(doc, [0, 1], { left: 60, top: 0, right: 60, bottom: 0 })).toThrow("all of page 2");
    expect(() => cropPages(doc, [0], { left: -1, top: 0, right: 0, bottom: 0 })).toThrow("negative");
    expect(() => cropPages(doc, [2], margins)).toThrow("out of range");
    expect(() => pageBoxes(doc, -1)).toThrow("out of range");
    expect(doc.findPage(0).get("CropBox").isNull()).toBe(true);
  });
});

describe("resizePages", () => {
  it("scales content, annotations, links and bookmark positions to fit", () => {
    const doc = build("A", 2);
    addSquare(doc, 0, [100, 100, 200, 200]);
    addLink(doc, 1, { Dest: dest(doc, 0, "XYZ", 100, 700, 0) });
    setOutline(doc, [{ title: "spot" }]);
    root(doc).get("Outlines", "First").put("Dest", dest(doc, 0, "XYZ", 100, 700, 0));
    resizePages(doc, [0], { width: 306, height: 500 }, { scaleContent: true, anchor: "center" });
    const out = reopen(doc);
    expect(pageBoxes(out, 0).media).toEqual({ width: 306, height: 500 });
    // Half size, with 104 points over, half above and half below.
    expect(rectOf(annots(out, 0)[0])).toEqual([50, 102, 100, 152]);
    expect(annots(out, 0)[0].get("BS", "W").asNumber()).toBe(2);
    expect(outline(out)[0].at).toEqual([50, 500 - 402]);
    expect(texts(out)).toEqual(["A1", "A2"]);
    expect(pageBoxes(out, 1).media).toEqual({ width: 612, height: 792 });
  });

  it("looks as expected, on a rotated page with a crop", () => {
    const doc = build("A", 1, LETTER, 270);
    cropPages(doc, [0], { left: 0, top: 0, right: 100, bottom: 0 });
    addSquare(doc, 0, [100, 500, 300, 700]);
    resizePages(doc, [0], { width: 500, height: 400 }, { scaleContent: true, anchor: "center" });
    const out = reopen(doc);
    expect(out.loadPage(0).getBounds()).toEqual([0, 0, 500, 400]);
    expect(matchesGolden("organize-resized", render(out, 0, 0.6))).toBe(true);
  });

  it("scales pages whose content uses patterns as a whole", () => {
    const doc = build("A", 1);
    const page = doc.findPage(0);
    const pattern = doc.addStream("1 0 0 rg 0 0 10 10 re f", {
      Type: doc.newName("Pattern"), PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 20, 20], XStep: 20, YStep: 20, Resources: {},
    });
    page.get("Resources").put("Pattern", { P1: pattern });
    page.put("Contents", doc.addStream("/Pattern cs /P1 scn 0 0 612 792 re f", {}));
    const before = render(doc, 0, 0.5);
    resizePages(doc, [0], { width: 306, height: 396 }, { scaleContent: true, anchor: "center" });
    const after = render(reopen(doc), 0, 1);
    expect([after.width, after.height]).toEqual([before.width, before.height]);
    const [a, b] = [new Uint8Array(before.pixels!), new Uint8Array(after.pixels!)];
    let differ = 0;
    for (let i = 1; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) > 60) differ++;
    expect(differ).toBeLessThan((a.length / 4) * 0.02);
  });

  it.each([0, 90, 180, 270] as const)("keeps the top-left corner in place without scaling, rotated %i", (rotate) => {
    const doc = build("A", 1, [0, 0, 300, 400], rotate);
    const before = render(doc, 0, 1);
    resizePages(doc, [0], { width: 500, height: 450 }, { scaleContent: false, anchor: "top-left" });
    const after = render(reopen(doc), 0, 1);
    expect([after.width, after.height]).toEqual([500, 450]);
    const [a, b] = [new Uint8Array(before.pixels!), new Uint8Array(after.pixels!)];
    let differ = 0;
    for (let y = 0; y < before.height; y++) {
      for (let x = 0; x < before.width; x++) if (a[(y * before.width + x) * 4 + 1] !== b[(y * after.width + x) * 4 + 1]) differ++;
    }
    expect(differ).toBeLessThan(50);
  });

  it("centres without scaling, and does not bring cropped content back", () => {
    const doc = build("A", 1, [0, 0, 300, 400]);
    cropPages(doc, [0], { left: 0, top: 100, right: 0, bottom: 0 });
    resizePages(doc, [0], { width: 500, height: 500 }, { scaleContent: false, anchor: "center" });
    const out = reopen(doc);
    expect(out.loadPage(0).getBounds()).toEqual([0, 0, 500, 500]);
    // The red block was cropped off the top, so the sheet stays blank where it would return.
    const picture = render(out, 0, 1);
    const pixels = new Uint8Array(picture.pixels!);
    let red = 0;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] > 150 && pixels[i + 1] < 100) red++;
    expect(red).toBe(0);
  });

  it("refuses bad sizes and pages", () => {
    const doc = build("A", 1);
    const options = { scaleContent: true, anchor: "center" } as const;
    expect(() => resizePages(doc, [0], { width: 0, height: 10 }, options)).toThrow("14,400");
    expect(() => resizePages(doc, [1], { width: 10, height: 10 }, options)).toThrow("out of range");
    expect(() => resizePages(doc, [], { width: 10, height: 10 }, options)).toThrow("No pages");
  });
});

describe("page labels", () => {
  const ranges: LabelRange[] = [
    { from: 0, style: "roman", prefix: "", start: 1 },
    { from: 2, style: "decimal", prefix: "", start: 1 },
    { from: 4, style: "LETTERS", prefix: "App-", start: 26 },
    { from: 6, style: "none", prefix: "Back", start: 1 },
  ];
  const expected = ["i", "ii", "1", "2", "App-Z", "App-AA", "Back"];

  it("writes numbers in every style", () => {
    const one = (style: LabelRange["style"], n: number) => pageLabel([{ from: 0, style, prefix: "", start: n }], 0);
    expect([1, 4, 9, 14, 1999, 3888].map((n) => one("roman", n))).toEqual(["i", "iv", "ix", "xiv", "mcmxcix", "mmmdccclxxxviii"]);
    expect(one("ROMAN", 40)).toBe("XL");
    expect([1, 26, 27, 52, 53].map((n) => one("letters", n))).toEqual(["a", "z", "aa", "zz", "aaa"]);
    expect(pageLabel([], 4)).toBe("5");
  });

  it("round trips through the file, and is removed by an empty or plain list", () => {
    const doc = build("A", 7);
    expect(labelRanges(doc)).toEqual([{ from: 0, style: "decimal", prefix: "", start: 1 }]);
    setLabelRanges(doc, ranges);
    const out = reopen(doc);
    expect(labelRanges(out)).toEqual(ranges);
    expect(pageLabels(out, 0, 100)).toEqual(expected);
    // MuPDF reads the same labels.
    expect(expected.map((_, i) => out.loadPage(i).getLabel())).toEqual(expected);
    setLabelRanges(out, []);
    expect(root(out).get("PageLabels").isNull()).toBe(true);
    setLabelRanges(out, ranges);
    setLabelRanges(out, [{ from: 0, style: "decimal", prefix: "", start: 1 }]);
    expect(root(out).get("PageLabels").isNull()).toBe(true);
    reopen(out);
  });

  it("reads a tree with nested kids", () => {
    const doc = build("A", 7);
    const leaf = (from: number, entry: Record<string, unknown>) => doc.addObject({ Limits: [from, from], Nums: [from, entry] });
    const middle = doc.addObject({ Limits: [2, 4], Kids: [leaf(2, { S: doc.newName("D") }), leaf(4, { S: doc.newName("A"), P: doc.newString("App-"), St: 26 })] });
    root(doc).put("PageLabels", { Kids: [leaf(0, { S: doc.newName("r") }), middle, leaf(6, { P: doc.newString("Back") })] });
    const out = reopen(doc);
    expect(labelRanges(out)).toEqual(ranges);
    expect(pageLabels(out, 3, 2)).toEqual(["2", "App-Z"]);
  });

  it("refuses bad ranges", () => {
    const doc = build("A", 2);
    const range = ranges[0];
    expect(() => setLabelRanges(doc, [{ ...range, from: 2 }])).toThrow("out of range");
    expect(() => setLabelRanges(doc, [range, range])).toThrow("same page");
    expect(() => setLabelRanges(doc, [{ ...range, start: 0 }])).toThrow("1 or more");
    expect(() => pageLabels(doc, 2, 1)).toThrow("out of range");
    expect(root(doc).get("PageLabels").isNull()).toBe(true);
  });
});

describe("splitting", () => {
  it("splits by count", () => {
    const doc = build("A", 5);
    doc.setMetaData("info:Title", "Report: a/b?");
    expect(splitPlan(doc, { kind: "count", pages: 2 })).toEqual([
      { from: 0, count: 2, name: "Report a b 1" },
      { from: 2, count: 2, name: "Report a b 2" },
      { from: 4, count: 1, name: "Report a b 3" },
    ]);
    expect(() => splitPlan(doc, { kind: "count", pages: 0 })).toThrow();
  });

  it("splits at bookmarks down to a level, with safe and distinct names", () => {
    const doc = build("A", 6);
    const long = "x".repeat(100);
    setOutline(doc, [
      { title: 'One: "two"\x07', page: 1, children: [{ title: "Sub", page: 2 }] },
      { title: "one two", page: 3 },
      { title: long, page: 4 },
      { title: long, page: 5 },
    ]);
    const top = splitPlan(doc, { kind: "bookmarks", level: 1 });
    expect(top.map((p) => [p.from, p.count])).toEqual([[0, 1], [1, 2], [3, 1], [4, 1], [5, 1]]);
    expect(top.map((p) => p.name)).toEqual(["Part", "One two", "one two 2", "x".repeat(80), "x".repeat(78) + " 2"]);
    expect(splitPlan(doc, { kind: "bookmarks", level: 2 }).map((p) => p.from)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(() => splitPlan(build("B", 1), { kind: "bookmarks", level: 1 })).toThrow("No bookmark at that level");
  });

  it("splits by size, counting shared objects once per file", () => {
    const doc = build("A", 6);
    const noise = (seed: number) => {
      const bytes = new Uint8Array(20_000);
      for (let i = 0, s = seed; i < bytes.length; i++) bytes[i] = (s = (s * 48271) % 2147483647) >> 8;
      return doc.addStream(bytes, {});
    };
    const shared = noise(99);
    for (let i = 0; i < 6; i++) doc.findPage(i).put("Resources", { Font: doc.findPage(i).get("Resources", "Font"), XObject: { S: shared, O: noise(i + 1) } });
    const parts = splitPlan(doc, { kind: "size", bytes: 65_000 });
    expect(parts.map((p) => p.count)).toEqual([2, 2, 2]);
    for (const part of parts) {
      const bytes = extractPart(doc, part);
      validatePdf(bytes);
      expect(bytes.length).toBeLessThanOrEqual(65_000);
      expect(bytes.length).toBeGreaterThan(55_000);
    }
    expect(splitPlan(doc, { kind: "size", bytes: 100 }).map((p) => p.count)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(() => splitPlan(doc, { kind: "size", bytes: 0 })).toThrow();
  });

  it("extracts a part with its links, fields, bookmarks, labels and properties", () => {
    const doc = linked("A");
    appendDocument(doc, linked("B"), 3, { bookmarks: true });
    addLink(doc, 3, { Dest: dest(doc, 0) }, [0, 0, 10, 10]);
    addLink(doc, 3, { A: { S: doc.newName("URI"), URI: doc.newString("https://example.com/") } }, [0, 20, 10, 30]);
    setLabelRanges(doc, [{ from: 0, style: "roman", prefix: "", start: 1 }, { from: 4, style: "decimal", prefix: "p", start: 7 }]);
    doc.setMetaData("info:Title", "Both");
    const pages = doc.countPages();
    const bytes = extractPart(doc, { from: 3, count: 3, name: "b" });
    validatePdf(bytes);
    const out = open(bytes);
    expect(texts(out)).toEqual(["B1", "B2", "B3"]);
    // The link back to A is gone; the web address and the links within the part remain.
    expect(links(out, 0).map((l) => l.page ?? l.uri)).toEqual([2, 2, 1, "https://example.com/"]);
    expect(tree(outline(out))).toEqual([["B start", 0, [["B end", 2]]]]);
    expect(fieldValues(out)).toEqual([["name_2", "B"]]);
    expect(pageLabels(out, 0, 3)).toEqual(["iv", "p7", "p8"]);
    expect(out.getMetaData("info:Title")).toBe("Both");
    expect(doc.countPages()).toBe(pages);
    expect(() => extractPart(doc, { from: 5, count: 2, name: "x" })).toThrow("out of range");
  });
});

// ---- The benchmark files, when they have been made -------------------------

/** Open a file without reading it all into memory, as the app does. */
function openFile(path: string): Doc {
  const fd = fs.openSync(path, "r");
  const stream = new mupdf.Stream({
    fileSize: () => fs.fstatSync(fd).size,
    read: (memory, offset, length, at) => fs.readSync(fd, memory, offset, length, at),
    close: () => fs.closeSync(fd),
  });
  return mupdf.Document.openDocument(stream, "application/pdf").asPDF()!;
}

describe.each([
  ["form-200.pdf", 200_000],
  ["text-5000.pdf", 1_000_000],
  ["scan-500mb.pdf", 50_000_000],
])("splitting %s by size", (name, target) => {
  const path = "bench/corpus/" + name;
  it.skipIf(!fs.existsSync(path))("estimates closely and quickly", { timeout: 120_000 }, () => {
    const doc = openFile(path);
    let start = performance.now();
    const parts = splitPlan(doc, { kind: "size", bytes: target });
    const planned = performance.now() - start;
    expect(parts.reduce((n, p) => n + p.count, 0)).toBe(doc.countPages());
    // The first, a middle one and the last full one.
    const tried = [...new Set([0, parts.length >> 1, Math.max(0, parts.length - 2)])];
    const sizes = tried.map((i) => {
      start = performance.now();
      const bytes = extractPart(doc, parts[i]);
      const took = performance.now() - start;
      if (name !== "scan-500mb.pdf") validatePdf(bytes);
      return `part ${i} (${parts[i].count} pages): ${bytes.length} bytes, ${(bytes.length / target).toFixed(3)} of target, extracted in ${took.toFixed(0)} ms`;
    });
    process.stdout.write(`${name}: ${doc.countPages()} pages, ${parts.length} parts of ${target}, planned in ${planned.toFixed(0)} ms\n${sizes.join("\n")}\n`);
    expect(planned).toBeLessThan(10_000);
  });
});
