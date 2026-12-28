import { describe, expect, it } from "vitest";
import { attachmentBytes, attachments, layers, setLayerVisible } from "../src/engine/extras";
import { fixture, mupdf } from "./helpers";

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = ReturnType<Doc["newDictionary"]>;

const sample = () => mupdf.Document.openDocument(fixture("sample.pdf"), "application/pdf").asPDF()!;
const loadPage = (doc: Doc, i = 0) => doc.loadPage(i) as InstanceType<typeof mupdf.PDFPage>;
const reopen = (doc: Doc) =>
  mupdf.Document.openDocument(doc.saveToBuffer("").asUint8Array().slice(), "application/pdf").asPDF()!;

/** Every byte value, so that nothing is lost to text handling. */
const binary = new Uint8Array(3000).map((_, i) => i % 256);
const when = new Date("2024-03-05T06:07:08Z");

function embed(doc: Doc, name: string, bytes: Uint8Array, type = "application/octet-stream") {
  return doc.addEmbeddedFile(name, type, bytes, when, when);
}

/** A file specification written by hand, with none of the optional entries. */
function bareSpec(doc: Doc, text: string) {
  const stream = doc.addStream(text, {});
  const spec = doc.newDictionary();
  spec.put("Type", doc.newName("Filespec"));
  const files = doc.newDictionary();
  files.put("F", stream);
  spec.put("EF", files);
  return doc.addObject(spec);
}

describe("attachments", () => {
  it("is empty for a document without any", () => {
    expect(attachments(sample())).toEqual([]);
  });

  it("lists embedded files and returns their bytes exactly", () => {
    const made = sample();
    made.insertEmbeddedFile("data.bin", embed(made, "data.bin", binary));
    made.insertEmbeddedFile("empty.txt", embed(made, "empty.txt", new Uint8Array(), "text/plain"));
    const spec = embed(made, "résumé.txt", new TextEncoder().encode("hello"), "text/plain");
    spec.put("Desc", made.newString("A short note"));
    made.insertEmbeddedFile("résumé.txt", spec);
    const doc = reopen(made);
    const list = attachments(doc);
    expect(list.map((a) => a.name)).toEqual(["data.bin", "empty.txt", "résumé.txt"]);
    expect(list[0]).toMatchObject({
      description: "",
      size: 3000,
      modified: when.toISOString(),
      mimeType: "application/octet-stream",
      page: null,
    });
    expect(list[1].size).toBe(0);
    expect(list[2]).toMatchObject({ description: "A short note", mimeType: "text/plain" });
    expect(attachmentBytes(doc, list[0].id)).toEqual(binary);
    expect(attachmentBytes(doc, list[1].id)).toEqual(new Uint8Array());
    expect(new TextDecoder().decode(attachmentBytes(doc, list[2].id))).toBe("hello");
    // The ids still work after another save.
    expect(attachmentBytes(reopen(doc), list[0].id)).toEqual(binary);
    expect(() => attachmentBytes(doc, "file:0:nothing")).toThrow("cannot find the attachment");
    expect(() => attachmentBytes(doc, "annot:999999")).toThrow("cannot find the attachment");
  });

  it("follows Kids, allows missing entries and skips damaged ones", () => {
    const made = sample();
    const leaf = (...pairs: [string, Obj][]) => {
      const names = made.newArray();
      for (const [key, value] of pairs) {
        names.push(made.newString(key));
        names.push(value);
      }
      const node = made.newDictionary();
      node.put("Names", names);
      return made.addObject(node);
    };
    const noStream = made.newDictionary();
    noStream.put("F", made.newString("elsewhere.txt"));
    const kids = made.newArray();
    kids.push(leaf(["a", bareSpec(made, "first")], ["b", made.newInteger(7)]));
    kids.push(made.newInteger(3));
    kids.push(leaf(["c", noStream], ["d", made.newIndirect(99999)], ["e", bareSpec(made, "last")]));
    const tree = made.newDictionary();
    tree.put("Kids", kids);
    const root = made.addObject(tree);
    // A branch that points back at the top must not loop.
    root.get("Kids").push(root);
    const names = made.newDictionary();
    names.put("EmbeddedFiles", root);
    made.getTrailer().get("Root").put("Names", names);

    const list = attachments(made);
    expect(list.map((a) => a.name)).toEqual(["a", "e"]);
    expect(list[0]).toMatchObject({ description: "", size: null, modified: null, mimeType: null, page: null });
    expect(new TextDecoder().decode(attachmentBytes(made, list[1].id))).toBe("last");
  });

  it("lists file-attachment annotations with their page", () => {
    const made = sample();
    const annot = loadPage(made, 2).createAnnotation("FileAttachment");
    annot.setRect([50, 50, 70, 70]);
    annot.setContents("Pinned here");
    annot.setFileSpec(embed(made, "pinned.bin", binary));
    annot.update();
    const doc = reopen(made);
    const list = attachments(doc);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: "pinned.bin", description: "Pinned here", size: 3000, page: 2 });
    expect(attachmentBytes(doc, list[0].id)).toEqual(binary);
  });
});

/**
 * One page with a black square for each of two layers, side by side. "Shown"
 * is on by default and "Hidden" is off; "Extra" draws nothing.
 */
function layered(config: (refs: Obj[], doc: Doc) => Record<string, unknown> = () => ({})) {
  const doc = new mupdf.PDFDocument();
  const refs = ["Shown", "Hidden", "Extra"].map((name) => {
    const group = doc.newDictionary();
    group.put("Type", doc.newName("OCG"));
    group.put("Name", doc.newString(name));
    return doc.addObject(group);
  });
  const resources = doc.addObject({ Properties: { A: refs[0], B: refs[1] } });
  const content = "/OC /A BDC 0 0 0 rg 10 10 30 30 re f EMC /OC /B BDC 0 0 0 rg 60 10 30 30 re f EMC";
  doc.insertPage(-1, doc.addPage([0, 0, 100, 50], 0, resources, content));
  doc.getTrailer().get("Root").put("OCProperties", {
    OCGs: refs,
    D: { OFF: [refs[1]], ...config(refs, doc) },
  });
  return reopen(doc);
}

/** Whether each square is painted: reads the pixel at its middle. */
function squares(pixmap: InstanceType<typeof mupdf.Pixmap>): boolean[] {
  const pixels = pixmap.getPixels();
  const n = pixmap.getNumberOfComponents();
  const painted = [25, 75].map((x) => pixels[25 * pixmap.getStride() + x * n] < 128);
  pixmap.destroy();
  return painted;
}
const draw = (page: ReturnType<Doc["loadPage"]>) =>
  squares(page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true));
const drawList = (list: InstanceType<typeof mupdf.DisplayList>) =>
  squares(list.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false));

const idOf = (doc: Doc, name: string) => layers(doc).find((l) => l.name === name)!.id;

describe("layers", () => {
  it("is empty for a document without any", () => {
    expect(layers(sample())).toEqual([]);
    expect(() => setLayerVisible(sample(), 0, true)).toThrow("The layer does not exist");
  });

  it("lists layers with their names and initial state", () => {
    const flat = { locked: false, depth: 0, group: null };
    const any = expect.any(Number);
    expect(layers(layered())).toEqual([
      { id: any, name: "Shown", visible: true, ...flat },
      { id: any, name: "Hidden", visible: false, ...flat },
      { id: any, name: "Extra", visible: true, ...flat },
    ]);
  });

  it("switches the right layer whatever order the groups are listed in", () => {
    const doc = new mupdf.PDFDocument();
    const made = [0, 1, 2].map((i) => doc.addObject({ Type: doc.newName("OCG"), Name: doc.newString("Carré " + i) }));
    const resources = doc.addObject({ Properties: { P0: made[0], P1: made[1], P2: made[2] } });
    const content = [0, 1].map((i) => "/OC /P" + i + " BDC 0 0 0 rg " + (10 + 50 * i) + " 10 30 30 re f EMC").join(" ");
    doc.insertPage(-1, doc.addPage([0, 0, 100, 50], 0, resources, content));
    // Listed out of object order, with a damaged entry among them.
    doc.getTrailer().get("Root").put("OCProperties", { OCGs: [made[1], 7, made[2], made[0]], D: {} });
    const opened = reopen(doc);
    const list = layers(opened);
    expect(list.map((l) => l.name)).toEqual(["Carré 1", "Carré 2", "Carré 0"]);
    for (const [name, painted] of [["Carré 0", [false, true]], ["Carré 1", [true, false]]] as const) {
      const { id } = list.find((l) => l.name === name)!;
      expect(setLayerVisible(opened, id, false).find((l) => l.id === id)!.visible).toBe(false);
      expect(draw(loadPage(opened))).toEqual(painted);
      setLayerVisible(opened, id, true);
    }
  });

  it("follows the Order array, its nesting and headings, and Locked", () => {
    const doc = layered(([a, b, c], d) => ({
      Order: [b, [a], [d.newString("More"), c]],
      Locked: [c],
    }));
    expect(layers(doc).map((l) => [l.name, l.depth, l.group, l.locked])).toEqual([
      ["Hidden", 0, null, false],
      ["Shown", 1, null, false],
      ["Extra", 1, "More", true],
    ]);
    expect(() => setLayerVisible(doc, idOf(doc, "Extra"), false)).toThrow("locked");
  });

  it("turns off the alternatives of a layer it shows", () => {
    const doc = layered(([a, b]) => ({ RBGroups: [[a, b]] }));
    expect(setLayerVisible(doc, idOf(doc, "Hidden"), true).map((l) => l.visible)).toEqual([false, true, true]);
    expect(draw(loadPage(doc))).toEqual([false, true]);
  });

  it("changes what the page draws, and back again", () => {
    const doc = layered();
    const page = loadPage(doc);
    expect(draw(page)).toEqual([true, false]);
    const before = page.toDisplayList(true);
    const [shown, hidden] = [idOf(doc, "Shown"), idOf(doc, "Hidden")];

    setLayerVisible(doc, hidden, true);
    setLayerVisible(doc, shown, false);
    // A page loaded earlier draws the new state...
    expect(draw(page)).toEqual([false, true]);
    expect(draw(loadPage(doc))).toEqual([false, true]);
    // ...but a display list made earlier keeps the old one.
    expect(drawList(before)).toEqual([true, false]);
    expect(drawList(page.toDisplayList(true))).toEqual([false, true]);

    setLayerVisible(doc, hidden, false);
    setLayerVisible(doc, shown, true);
    expect(draw(page)).toEqual([true, false]);
  });

  it("does not change the document or the file", () => {
    const doc = layered();
    const before = doc.saveToBuffer("incremental").asUint8Array().slice();
    setLayerVisible(doc, idOf(doc, "Shown"), false);
    setLayerVisible(doc, idOf(doc, "Hidden"), true);
    expect(doc.hasUnsavedChanges()).toBe(false);
    expect(doc.saveToBuffer("incremental").asUint8Array()).toEqual(before);
    // A full rewrite keeps the document's own defaults.
    expect(layers(reopen(doc)).map((l) => l.visible)).toEqual([true, false, true]);
  });
});
