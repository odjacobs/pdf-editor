import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import type { CheckReport, EngineApi, TagNode } from "../src/engine/types";
import { fixture, makePdf, mupdf, openFixture, rule, t, validatePdf } from "./helpers";

type Pdf = InstanceType<typeof mupdf.PDFDocument>;
type Obj = InstanceType<typeof mupdf.PDFObject>;

/** The tree as one line per element: type, and the start of its text. */
const outline = (nodes: TagNode[], depth = 0): string[] =>
  nodes.flatMap((n) => [`${"  ".repeat(depth)}${n.type}${n.text ? ` ${n.text.slice(0, 30)}` : ""}`, ...outline(n.children, depth + 1)]);
const flat = (nodes: TagNode[]): TagNode[] => nodes.flatMap((n) => [n, ...flat(n.children)]);
const statuses = (report: CheckReport) => Object.fromEntries(report.results.map((r) => [r.id, r.status]));
const failed = (report: CheckReport) => report.results.filter((r) => r.status === "failed").map((r) => r.id).sort();

function open(bytes: Uint8Array) {
  const engine = createEngine(mupdf);
  const info = engine.open(bytes);
  return { engine, info };
}
const draw = (engine: EngineApi, pages: number) => Array.from({ length: pages }, (_, i) => Buffer.from(engine.renderPage(i, 1).pixels!));
const saved = (engine: EngineApi) => engine.save().bytes!;
const unchanged = (engine: EngineApi, before: Buffer[]) =>
  draw(engine, before.length).forEach((p, i) => expect(p.equals(before[i]), `page ${i + 1} looks as before`).toBe(true));

function picture(doc: Pdf, width: number, height: number, shade: number): Obj {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false);
  pixmap.clear(shade);
  return doc.addImage(new mupdf.Image(pixmap.asPNG()));
}

/** A page with a title, a list, a ruled table, a picture, a page number and a rule. */
function rich(): Uint8Array {
  const table =
    rule(72, 300, 372, 300) + rule(72, 320, 372, 320) + rule(72, 340, 372, 340) +
    rule(72, 300, 72, 340) + rule(222, 300, 222, 340) + rule(372, 300, 372, 340) +
    t("F2", 11, 80, 314, "Item") + t("F2", 11, 230, 314, "Count") + t("F1", 11, 80, 334, "Pallets") + t("F1", 11, 230, 334, "40");
  const content =
    t("F2", 24, 72, 90, "Stock report") +
    t("F1", 11, 72, 130, "Counts were taken on Monday and checked again on Friday of the same week.") +
    t("F1", 11, 72, 180, "- First item of the list") +
    t("F1", 11, 72, 196, "- Second item of the list") +
    table +
    "q 120 0 0 80 72 292 cm /Im Do Q\n" +
    t("F1", 9, 300, 775, "1");
  return makePdf([content], (doc, page) => {
    const xobjects = doc.newDictionary();
    xobjects.put("Im", picture(doc, 30, 20, 90));
    page.get("Resources").put("XObject", xobjects);
  });
}

/** Two pages with marks left by other programs: an MCID with no tree, an artifact, invisible text, a form XObject, an inline picture and two streams. */
function awkward(): Uint8Array {
  return makePdf(["", ""], (doc, page, n) => {
    const fonts = page.get("Resources").get("Font");
    const form = doc.newDictionary();
    form.put("Type", doc.newName("XObject"));
    form.put("Subtype", doc.newName("Form"));
    const box = doc.newArray();
    for (const v of [0, 0, 612, 792]) box.push(doc.newInteger(v));
    form.put("BBox", box);
    const inner = doc.newDictionary();
    inner.put("Font", fonts);
    form.put("Resources", inner);
    const own = doc.newDictionary();
    const xobjects = doc.newDictionary();
    xobjects.put("Fm", doc.addStream(t("F1", 11, 72, 300, "Words kept inside a form."), form));
    own.put("Font", fonts);
    own.put("XObject", xobjects);
    page.put("Resources", own);
    const streams = doc.newArray();
    for (const content of [
      "q /P <</MCID 7 /Lang (fr)>> BDC " + t("F1", 11, 72, 100, "Marked before.") + "EMC",
      "/Artifact BMC " + t("F1", 9, 72, 130, "decoration") + "EMC 3 Tr " + t("F1", 11, 72, 200, "Read from a scan.") + "0 Tr /Fm Do q 9 0 0 9 72 500 cm BI /W 1 /H 1 /CS /G /BPC 8 ID A EI Q Q",
    ]) streams.push(doc.addStream(content, doc.newDictionary()));
    page.put("Contents", streams);
    if (n === 1) page.put("Rotate", 90);
  });
}

describe("autotag", () => {
  for (const name of ["tier1.pdf", "sample.pdf", "form.pdf"]) {
    it(`tags ${name} without changing how it looks, and the tags survive saving`, () => {
      const { engine, info } = openFixture(name);
      const before = draw(engine, info.pages.length);
      const result = engine.autotag({ language: "en-US" });
      expect(result.counts.Document).toBe(1);
      unchanged(engine, before);
      const tree = outline(engine.tagTree().nodes);

      const bytes = saved(engine);
      validatePdf(bytes);
      const again = open(bytes);
      expect(outline(again.engine.tagTree().nodes)).toEqual(tree);
      unchanged(again.engine, before);
      const results = statuses(again.engine.accessibilityCheck());
      for (const id of ["tagged", "language", "content", "annotations", "tab-order", "fields-tagged", "rows", "cells", "headers", "regular", "list-items", "list-parts", "headings", "nested-alt", "alt-content", "alt-hides", "encoding"]) {
        expect(results[id], id).toBe("passed");
      }
    });
  }

  it("makes headings, paragraphs and links of the Tier 1 book", () => {
    const { engine } = openFixture("tier1.pdf");
    engine.autotag();
    const tree = outline(engine.tagTree().nodes);
    expect(tree.slice(0, 6)).toEqual(["Document", "  H1 Chapter 1: Introduction", "  P The warehouse handbook, page 1", "  P Every pallet is counted when i", "  P", "    Link Go to chapter 4"]);
    expect(tree).toContain("  H1 Chapter 6: Index");
  });

  it("describes links by their own words", () => {
    const { engine } = openFixture("tier1.pdf");
    engine.autotag();
    const contents = new mupdf.PDFDocument(saved(engine)).findPage(0).get("Annots").get(0).get("Contents");
    expect(contents.isString()).toBe(true);
    expect(contents.asString()).toBe("Go to chapter 4");
  });

  it("gives form fields a Form tag each, among the text", () => {
    const { engine } = openFixture("form.pdf");
    expect(engine.autotag().counts.Form).toBe(7);
    const tree = outline(engine.tagTree().nodes);
    expect(tree.slice(2, 5)).toEqual(["  P Name", "  Form", "  P Notes"]);
    const form = flat(engine.tagTree().nodes).find((n) => n.type === "Form")!;
    expect(engine.tagPlaces(form.id)[0].page).toBe(0);
  });

  it("finds lists, tables, pictures and page numbers", () => {
    const { engine } = open(rich());
    const before = draw(engine, 1);
    const result = engine.autotag();
    unchanged(engine, before);
    expect(result.counts).toMatchObject({ H1: 1, L: 1, LI: 2, LBody: 2, Table: 1, TR: 2, TH: 2, TD: 2, Figure: 1 });
    const nodes = flat(engine.tagTree().nodes);
    expect(nodes.filter((n) => n.type === "TH").map((n) => n.text)).toEqual(["Item", "Count"]);
    expect(nodes.some((n) => n.text === "1")).toBe(false);
    expect(failed(engine.accessibilityCheck())).toEqual(["figures", "language", "title"]);
    const [figure] = engine.figures();
    expect(figure.place!.box.map(Math.round)).toEqual([72, 420, 192, 500]);
    validatePdf(saved(engine));
  });

  it("copes with rotated pages, invisible text, form XObjects, earlier marks and several streams", () => {
    const { engine } = open(awkward());
    const before = draw(engine, 2);
    engine.autotag();
    unchanged(engine, before);
    const text = flat(engine.tagTree().nodes).map((n) => n.text).join("|");
    // Once on each page. Text inside a form XObject is tagged with its form, but not shown in the preview.
    for (const words of ["Marked before.", "Read from a scan."]) expect(text.split(words)).toHaveLength(3);
    expect(text).not.toContain("decoration");
    expect(statuses(engine.accessibilityCheck()).content).toBe("passed");
    const out = saved(engine);
    validatePdf(out);
    const first = new mupdf.PDFDocument(out).findPage(0).get("Contents").get(0).readStream().asString();
    expect(first).not.toMatch(/MCID 7/);
    expect(first).toContain("/Lang (fr)");
  });

  it("leaves a header added by this editor an artifact that can still be removed", () => {
    const { engine } = openFixture("sample.pdf");
    engine.setHeaderFooter({
      slots: { headerCenter: "Confidential" },
      font: "sans",
      size: 10,
      color: [0, 0, 0],
      margins: { top: 36, bottom: 36, left: 36, right: 36 },
      range: { from: 0, to: 5, subset: "all" },
      startNumber: 1,
      dateText: "",
      fileName: "",
    });
    engine.autotag();
    expect(flat(engine.tagTree().nodes).map((n) => n.text).join("|")).not.toContain("Confidential");
    expect(statuses(engine.accessibilityCheck()).content).toBe("passed");
    engine.setHeaderFooter(null);
    expect(statuses(engine.accessibilityCheck()).content).toBe("passed");
    validatePdf(saved(engine));
  });

  it("refuses a tagged document unless told to replace its tags", () => {
    const { engine } = openFixture("sample.pdf");
    engine.autotag();
    const tree = outline(engine.tagTree().nodes);
    expect(() => engine.autotag()).toThrow(/already has tags/);
    engine.autotag({ replace: true });
    expect(outline(engine.tagTree().nodes)).toEqual(tree);
    expect(failed(engine.accessibilityCheck())).not.toContain("content");
    validatePdf(saved(engine));
  });

  it("is one step to undo", () => {
    const { engine } = openFixture("sample.pdf");
    engine.autotag();
    engine.undo();
    expect(engine.accessibilityInfo().tagged).toBe(false);
    expect(engine.tagTree().nodes).toEqual([]);
  });
});

/** Two pages tagged by hand: a role-mapped heading, a paragraph over both pages and a figure. */
function tagged(): Uint8Array {
  const bytes = makePdf([
    "/Head <</MCID 0>> BDC " + t("F2", 20, 72, 80, "The title") + "EMC\n" +
      "/P <</MCID 1>> BDC " + t("F1", 11, 72, 120, "Starts here") + "EMC\n" +
      "/Figure <</MCID 2>> BDC 0.5 g 72 500 100 60 re f EMC\n",
    "/P <</MCID 0>> BDC " + t("F1", 11, 72, 80, "and ends here.") + "EMC\n",
  ]);
  const doc = new mupdf.PDFDocument(bytes);
  const root = doc.getTrailer().get("Root");
  const tree = doc.addObject(doc.newDictionary());
  tree.put("Type", doc.newName("StructTreeRoot"));
  const roles = doc.newDictionary();
  roles.put("Head", doc.newName("H1"));
  tree.put("RoleMap", roles);
  const element = (type: string, parent: Obj) => {
    const e = doc.addObject(doc.newDictionary());
    e.put("Type", doc.newName("StructElem"));
    e.put("S", doc.newName(type));
    e.put("P", parent);
    return e;
  };
  const list = (...kids: (Obj | number)[]) => {
    const array = doc.newArray();
    for (const kid of kids) array.push(typeof kid === "number" ? doc.newInteger(kid) : kid);
    return array;
  };
  const document = element("Document", tree);
  const heading = element("Head", document);
  heading.put("Pg", doc.findPage(0));
  heading.put("K", 0);
  const paragraph = element("P", document);
  paragraph.put("Pg", doc.findPage(0));
  const mcr = doc.newDictionary();
  mcr.put("Type", doc.newName("MCR"));
  mcr.put("Pg", doc.findPage(1));
  mcr.put("MCID", 0);
  paragraph.put("K", list(1, mcr));
  const figure = element("Figure", document);
  figure.put("Pg", doc.findPage(0));
  figure.put("K", 2);
  document.put("K", list(heading, paragraph, figure));
  tree.put("K", document);
  doc.findPage(0).put("StructParents", 0);
  doc.findPage(1).put("StructParents", 1);
  const parents = doc.newDictionary();
  parents.put("Nums", list(0, list(heading, paragraph, figure), 1, list(paragraph)));
  tree.put("ParentTree", parents);
  root.put("StructTreeRoot", tree);
  return doc.saveToBuffer("").asUint8Array().slice();
}

/** For each page, the type of the element each MCID leads to in the parent tree, read with MuPDF alone. */
function parentsOf(bytes: Uint8Array): string[][] {
  const doc = new mupdf.PDFDocument(bytes);
  const nums = doc.getTrailer().get("Root", "StructTreeRoot", "ParentTree", "Nums");
  const map = new Map<number, Obj>();
  for (let i = 0; i < nums.length; i += 2) map.set(nums.get(i).asNumber(), nums.get(i + 1));
  return Array.from({ length: doc.countPages() }, (_, p) => {
    const key = doc.findPage(p).get("StructParents");
    const entry = key.isNumber() ? map.get(key.asNumber()) : undefined;
    if (!entry) return [];
    return Array.from({ length: entry.length }, (_, i) => (entry.get(i).isNull() ? "-" : entry.get(i).get("S").asName()));
  });
}

describe("a tagged document", () => {
  const nodes = (engine: EngineApi) => flat(engine.tagTree().nodes);
  const node = (engine: EngineApi, type: string) => nodes(engine).find((n) => n.type === type)!;

  it("is read as a tree, with role map, pages, text and places", () => {
    const { engine } = open(tagged());
    expect(outline(engine.tagTree().nodes)).toEqual(["Document", "  Head The title", "  P Starts here and ends here.", "  Figure"]);
    expect(node(engine, "Head").standardType).toBe("H1");
    expect(node(engine, "P").pages).toEqual([0, 1]);
    const places = engine.tagPlaces(node(engine, "P").id);
    expect(places.map((p) => p.page)).toEqual([0, 1]);
    expect(places[0].box[0]).toBeCloseTo(72, 0);
    expect(places[0].box[3]).toBeGreaterThan(120);
    expect(engine.tagPlaces(node(engine, "Figure").id)[0].box.map(Math.round)).toEqual([72, 232, 172, 292]);
  });

  it("has its tags' properties changed", () => {
    const { engine } = open(tagged());
    engine.setTagProperties(node(engine, "Figure").id, { alt: "A grey box", title: "Box", lang: "de", actualText: "x" });
    engine.setTagProperties(node(engine, "Figure").id, { actualText: "" });
    engine.setTagProperties(node(engine, "Head").id, { type: "H2" });
    const again = open(saved(engine)).engine;
    expect(node(again, "Figure")).toMatchObject({ alt: "A grey box", title: "Box", lang: "de" });
    expect(node(again, "Figure").actualText).toBeUndefined();
    expect(node(again, "H2").text).toBe("The title");
    expect(() => again.setTagProperties(node(again, "H2").id, { type: " " })).toThrow();
  });

  it("has its tags moved, and not into themselves", () => {
    const { engine } = open(tagged());
    engine.moveTag(node(engine, "Figure").id, node(engine, "Document").id, 0);
    expect(outline(engine.tagTree().nodes)).toEqual(["Document", "  Figure", "  Head The title", "  P Starts here and ends here."]);
    expect(() => engine.moveTag(node(engine, "Document").id, node(engine, "P").id, 0)).toThrow(/into itself/);
    engine.moveTag(node(engine, "P").id, node(engine, "Figure").id, 0);
    engine.moveTag(node(engine, "Head").id, 0, 0);
    const bytes = saved(engine);
    validatePdf(bytes);
    expect(outline(open(bytes).engine.tagTree().nodes)).toEqual(["Head The title", "Document", "  Figure", "    P Starts here and ends here."]);
    expect(parentsOf(bytes)).toEqual([["Head", "P", "Figure"], ["P"]]);
  });

  it("has a tag deleted, its content made an artifact or left untagged", () => {
    for (const content of ["artifact", "untagged"] as const) {
      const { engine } = open(tagged());
      const before = draw(engine, 2);
      engine.deleteTag(node(engine, "P").id, content);
      expect(outline(engine.tagTree().nodes)).toEqual(["Document", "  Head The title", "  Figure"]);
      unchanged(engine, before);
      const bytes = saved(engine);
      validatePdf(bytes);
      expect(parentsOf(bytes)).toEqual([["Head", "-", "Figure"], []]);
      expect(statuses(open(bytes).engine.accessibilityCheck()).content).toBe(content === "artifact" ? "passed" : "failed");
    }
  });

  it("gives its reading order, which can be changed, and regions that can be retagged", () => {
    const { engine } = open(tagged());
    const order = () => engine.readingOrder(0).map((r) => r.type);
    expect(order()).toEqual(["Head", "P", "Figure"]);
    engine.moveRegion(0, node(engine, "Figure").id, -1);
    expect(order()).toEqual(["Head", "Figure", "P"]);
    engine.moveRegion(0, node(engine, "Head").id, 1);
    expect(order()).toEqual(["Figure", "Head", "P"]);
    expect(() => engine.moveRegion(0, node(engine, "Figure").id, -1)).toThrow(/farther/);

    engine.setRegionType(node(engine, "P").id, "L");
    expect(outline(engine.tagTree().nodes).slice(-3)).toEqual(["  L", "    LI", "      LBody Starts here and ends here."]);
    engine.setRegionType(node(engine, "L").id, "Table");
    expect(outline(engine.tagTree().nodes).slice(-3)).toEqual(["  Table", "    TR", "      TD Starts here and ends here."]);
    engine.setRegionType(node(engine, "Table").id, "H2");
    expect(outline(engine.tagTree().nodes).at(-1)).toBe("  H2 Starts here and ends here.");
    let bytes = saved(engine);
    validatePdf(bytes);
    expect(parentsOf(bytes)).toEqual([["Head", "H2", "Figure"], ["H2"]]);

    engine.setRegionType(node(engine, "Figure").id, "Artifact");
    expect(order()).toEqual(["Head", "H2"]);
    bytes = saved(engine);
    validatePdf(bytes);
    expect(statuses(open(bytes).engine.accessibilityCheck()).content).toBe("passed");
  });

  it("has the document's title, language and flags set", () => {
    const { engine } = open(tagged());
    expect(engine.accessibilityInfo()).toEqual({ tagged: true, marked: false, title: "", lang: "", displayTitle: false });
    engine.setAccessibilityProperties({ title: "Stock & more", lang: "en-GB", displayTitle: true, marked: true });
    const bytes = saved(engine);
    expect(open(bytes).engine.accessibilityInfo()).toEqual({ tagged: true, marked: true, title: "Stock & more", lang: "en-GB", displayTitle: true });
    expect(new mupdf.PDFDocument(bytes).getTrailer().get("Root", "Metadata").readStream().asString()).toContain("Stock &amp; more</rdf:li>");
  });
});

describe("the accessibility check", () => {
  it("fails an untagged document and offers what can be done", () => {
    const { engine } = openFixture("form.pdf");
    const report = engine.accessibilityCheck();
    expect(failed(report)).toEqual([
      "alt-content", "alt-hides", "annotations", "cells", "content", "field-descriptions", "fields-tagged", "figures", "headers",
      "headings", "language", "list-items", "list-parts", "nested-alt", "regular", "rows", "tab-order", "tagged", "title",
    ]);
    expect(Object.fromEntries(report.results.filter((r) => r.fix).map((r) => [r.id, r.fix]))).toMatchObject({ tagged: "autotag", language: "language", title: "title", "tab-order": "tabs" });
    expect(statuses(report)).toMatchObject({ permission: "passed", "image-only": "passed", bookmarks: "passed", contrast: "manual", "reading-order": "manual" });
    expect(report.passed + report.failed + report.manual).toBe(report.results.length);
  });

  it("passes once everything is put right", () => {
    const { engine } = openFixture("sample.pdf");
    engine.autotag({ language: "en" });
    engine.setAccessibilityProperties({ title: "Samples", displayTitle: true });
    const report = engine.accessibilityCheck();
    expect(failed(report)).toEqual([]);
    expect(report.manual).toBe(2);
  });

  it("finds a scanned page", () => {
    const bytes = makePdf(["q 612 0 0 792 0 0 cm /Im Do Q"], (doc, page) => {
      const xobjects = doc.newDictionary();
      xobjects.put("Im", picture(doc, 8, 8, 200));
      page.get("Resources").put("XObject", xobjects);
    });
    const { engine } = open(bytes);
    expect(statuses(engine.accessibilityCheck())["image-only"]).toBe("failed");
    engine.autotag();
    expect(engine.figures()).toHaveLength(1);
  });

  it("asks for bookmarks from 21 pages", () => {
    expect(statuses(open(makePdf(Array(20).fill(""))).engine.accessibilityCheck()).bookmarks).toBe("passed");
    expect(statuses(open(makePdf(Array(21).fill(""))).engine.accessibilityCheck()).bookmarks).toBe("failed");
  });

  it("refuses a protection that shuts screen readers out", () => {
    const doc = new mupdf.PDFDocument(fixture("sample.pdf"));
    const bytes = doc.saveToBuffer("encrypt=aes-256,owner-password=x,permissions=-3904").asUint8Array().slice();
    expect(statuses(open(bytes).engine.accessibilityCheck()).permission).toBe("failed");
  });

  it("finds alternate text that hides or has nothing, bad tables and lists, and skipped headings", () => {
    const { engine } = open(rich());
    engine.autotag({ language: "en" });
    engine.setAccessibilityProperties({ title: "Stock", displayTitle: true });
    const all = () => flat(engine.tagTree().nodes);
    const first = (type: string) => all().find((n) => n.type === type)!;
    const ids = () => failed(engine.accessibilityCheck());
    /** Make a change or two, see what the check says, and take them back. */
    const after = (...changes: (() => unknown)[]) => {
      for (const change of changes) change();
      const found = ids();
      for (let i = 0; i < changes.length; i++) engine.undo();
      return found;
    };

    expect(ids()).toEqual(["figures"]);
    engine.setTagProperties(first("Figure").id, { alt: "A photograph" });
    expect(ids()).toEqual([]);
    expect(after(() => engine.setTagProperties(first("L").id, { alt: "A list" }), () => engine.setTagProperties(first("LBody").id, { alt: "An item" }))).toEqual(["nested-alt"]);
    expect(after(() => engine.setTagProperties(first("H1").id, { type: "H3" }))).toEqual(["headings"]);
    expect(after(() => engine.setTagProperties(first("TH").id, { type: "TD" }), () => engine.setTagProperties(first("TH").id, { type: "TD" }))).toEqual(["headers"]);
    expect(after(() => engine.moveTag(first("TD").id, first("TR").id, 0))).toContain("regular");
    expect(after(() => engine.moveTag(first("TD").id, first("Document").id, 0))).toContain("cells");
    expect(after(() => engine.moveTag(first("TR").id, first("Document").id, 0))).toContain("rows");
    expect(after(() => engine.moveTag(first("LI").id, first("Document").id, 0))).toContain("list-items");
    expect(after(() => engine.moveTag(first("LBody").id, first("Document").id, 0))).toContain("list-parts");
    expect(ids()).toEqual([]);
  });

  it("finds content and comments added after tagging, and alternate text over a link", () => {
    const { engine } = openFixture("tier1.pdf");
    engine.autotag();
    const nodes = flat(engine.tagTree().nodes);
    const paragraph = nodes.find((n) => n.children.some((c) => c.type === "Link"))!;
    engine.setTagProperties(paragraph.id, { alt: "hides it" });
    expect(failed(engine.accessibilityCheck())).toContain("alt-hides");
    engine.addAnnotation(1, { type: "Text", at: [100, 100], text: "note", color: [1, 1, 0] });
    expect(failed(engine.accessibilityCheck())).toContain("annotations");
  });
});
