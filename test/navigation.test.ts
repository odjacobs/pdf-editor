import { describe, expect, it } from "vitest";
import { links, outline, parsePdfDate, properties } from "../src/engine/navigation";
import { fixture, mupdf } from "./helpers";

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = ReturnType<Doc["newNull"]>;

const LETTER: [number, number, number, number] = [0, 0, 612, 792];

/** A new document of blank pages. */
function blank(pages = 3, box = LETTER, rotate: 0 | 90 | 180 | 270 = 0): Doc {
  const doc = new mupdf.PDFDocument();
  for (let i = 0; i < pages; i++) doc.insertPage(-1, doc.addPage(box, rotate, {}, ""));
  return doc;
}

const root = (doc: Doc) => doc.getTrailer().get("Root");

/** An explicit destination array; null leaves a coordinate blank. */
function dest(doc: Doc, page: number, kind: string, ...values: (number | null)[]): Obj {
  const array = doc.newArray();
  array.push(doc.findPage(page));
  array.push(doc.newName(kind));
  for (const value of values) array.push(value === null ? doc.newNull() : value);
  return array;
}

const uriAction = (doc: Doc, uri: string) => ({ S: doc.newName("URI"), URI: doc.newString(uri) });

function addLink(doc: Doc, page: number, entries: Record<string, unknown>, rect = [100, 600, 250, 700]) {
  const object = doc.findPage(page);
  if (!object.get("Annots").isArray()) object.put("Annots", doc.newArray());
  object.get("Annots").push(doc.addObject({ Type: doc.newName("Annot"), Subtype: doc.newName("Link"), Rect: rect, ...entries }));
}

type Item = { title: string; open?: boolean; entries?: Record<string, unknown>; children?: Item[] };

function setOutline(doc: Doc, items: Item[]) {
  const top = doc.addObject({ Type: doc.newName("Outlines") });
  root(doc).put("Outlines", top);
  function add(parent: Obj, list: Item[]) {
    const objects = list.map((item) => doc.addObject({ Title: doc.newString(item.title), Parent: parent, ...item.entries }));
    objects.forEach((object, i) => {
      if (i + 1 < objects.length) object.put("Next", objects[i + 1]);
      const children = list[i].children;
      if (children?.length) {
        object.put("Count", list[i].open ? children.length : -children.length);
        add(object, children);
      }
    });
    parent.put("First", objects[0]);
    parent.put("Last", objects[objects.length - 1]);
  }
  add(top, items);
}

/** Save and open again, so that reading is tested on a file as it comes from disk. */
function reopen(doc: Doc, options = "", password = ""): Doc {
  const opened = mupdf.Document.openDocument(doc.saveToBuffer(options).asUint8Array().slice(), "application/pdf").asPDF()!;
  if (opened.needsPassword()) opened.authenticatePassword(password);
  return opened;
}

describe("outline", () => {
  it("returns nested bookmarks with their pages, positions and addresses", () => {
    const doc = blank();
    setOutline(doc, [
      {
        title: "Chapter 1 – é",
        open: true,
        entries: { Dest: dest(doc, 0, "Fit") },
        children: [
          { title: "Section", entries: { Dest: dest(doc, 2, "XYZ", 72, 700, 0) }, children: [{ title: "Deeper", entries: { A: { S: doc.newName("GoTo"), D: dest(doc, 1, "FitH", 500) } } }] },
        ],
      },
      { title: "Web", entries: { A: uriAction(doc, "https://example.com/") } },
      { title: "Heading only" },
      { title: "Script", entries: { A: { S: doc.newName("JavaScript"), JS: doc.newString("app.alert(1)") } } },
    ]);
    const opened = reopen(doc);
    const leaf = { uri: null, open: false, children: [] };
    const tree = outline(opened);
    expect(tree).toEqual([
      {
        title: "Chapter 1 – é",
        page: 0,
        at: null,
        uri: null,
        open: true,
        children: [
          { title: "Section", page: 2, at: [72, 92], uri: null, open: false, children: [{ ...leaf, title: "Deeper", page: 1, at: [0, 292] }] },
        ],
      },
      { ...leaf, title: "Web", page: null, at: null, uri: "https://example.com/" },
      { ...leaf, title: "Heading only", page: null, at: null },
      { ...leaf, title: "Script", page: null, at: null },
    ]);
    expect(JSON.parse(JSON.stringify(tree))).toEqual(tree);
    // Reading must not leave changes behind for the next save to pick up.
    expect(opened.hasUnsavedChanges()).toBe(false);
  });

  it("is empty for a document without one", () => {
    expect(outline(blank())).toEqual([]);
  });

  it("stops where the chain loops back on itself", () => {
    const doc = blank();
    setOutline(doc, [{ title: "A" }, { title: "B" }]);
    const a = root(doc).get("Outlines", "First");
    const b = a.get("Next");
    b.put("Next", a);
    a.put("First", a);
    b.put("First", b);
    expect(outline(reopen(doc)).map((n) => [n.title, n.children.length])).toEqual([["A", 0], ["B", 0]]);
  });

  it("cuts off absurd depth and absurd length", () => {
    const deep = blank(1);
    let item: Item = { title: "bottom" };
    for (let i = 0; i < 200; i++) item = { title: String(i), children: [item] };
    setOutline(deep, [item]);
    let depth = 0;
    for (let node = outline(deep)[0]; node; node = node.children[0]) depth++;
    expect(depth).toBe(64);

    const long = blank(1);
    setOutline(long, Array.from({ length: 20_050 }, (_, i) => ({ title: String(i) })));
    expect(outline(long)).toHaveLength(20_000);
  });

  it("finds pages in a nested page tree", () => {
    const doc = blank(6);
    const top = root(doc).get("Pages");
    const pages = Array.from({ length: 6 }, (_, i) => doc.findPage(i));
    const groups = [pages.slice(0, 2), pages.slice(2, 6)].map((list) => {
      const node = doc.addObject({ Type: doc.newName("Pages"), Parent: top, Kids: [], Count: list.length });
      for (const page of list) {
        node.get("Kids").push(page);
        page.put("Parent", node);
      }
      return node;
    });
    top.put("Kids", groups);
    setOutline(doc, [5, 0, 3, 2].map((n) => ({ title: String(n), entries: { Dest: dest(doc, n, "Fit") } })));
    expect(outline(reopen(doc)).map((n) => n.page)).toEqual([5, 0, 3, 2]);
  });
});

describe("links", () => {
  it("gives internal and external links and leaves out dead ones", () => {
    const doc = blank();
    addLink(doc, 1, { Dest: dest(doc, 2, "XYZ", 72, 700, null) });
    addLink(doc, 1, { A: uriAction(doc, "mailto:someone@example.com") });
    addLink(doc, 1, { A: { S: doc.newName("Named"), N: doc.newName("NextPage") } });
    addLink(doc, 1, { A: { S: doc.newName("Named"), N: doc.newName("PrevPage") } });
    addLink(doc, 1, { A: { S: doc.newName("Launch"), F: doc.newString("setup.exe") } });
    addLink(doc, 1, { Dest: doc.newString("no such name") });
    addLink(doc, 1, {});
    const bounds = [100, 92, 250, 192];
    const opened = reopen(doc);
    expect(links(opened, 1)).toEqual([
      { bounds, page: 2, at: [72, 92], uri: null },
      { bounds, page: null, at: null, uri: "mailto:someone@example.com" },
      { bounds, page: 2, at: null, uri: null },
      { bounds, page: 0, at: null, uri: null },
    ]);
    expect(links(opened, 0)).toEqual([]);
    expect(() => links(opened, 3)).toThrow("out of range");
    expect(opened.hasUnsavedChanges()).toBe(false);
  });

  it("resolves named destinations of both kinds", () => {
    const doc = blank();
    root(doc).put("Dests", { old: dest(doc, 1, "XYZ", 10, 700, 0) });
    const leaf = (names: [string, Obj][]) =>
      doc.addObject({ Limits: [doc.newString(names[0][0]), doc.newString(names[names.length - 1][0])], Names: names.flatMap(([n, d]) => [doc.newString(n), d]) });
    const wrapped = doc.addObject({ D: dest(doc, 2, "XYZ", 20, 600, 0) });
    root(doc).put("Names", {
      Dests: { Kids: [leaf([["alpha", dest(doc, 0, "Fit")], ["beta", dest(doc, 1, "Fit")]]), leaf([["chapitre é", wrapped]])] },
    });
    for (const name of [doc.newName("old"), doc.newString("beta"), doc.newString("chapitre é")]) addLink(doc, 0, { Dest: name });
    addLink(doc, 0, { A: { S: doc.newName("GoTo"), D: doc.newString("alpha") } });
    expect(links(reopen(doc), 0).map((l) => [l.page, l.at])).toEqual([[1, [10, 92]], [1, null], [2, [20, 192]], [0, null]]);
  });

  // A MediaBox away from 0,0, at every rotation, with and without a CropBox and a larger unit.
  const box: [number, number, number, number] = [50, 100, 650, 900];
  for (const rotate of [0, 90, 180, 270] as const) {
    for (const variant of ["plain", "cropped", "scaled"]) {
      it(`uses page space on a ${variant} page turned ${rotate} degrees`, () => {
        const doc = blank(2, box, rotate);
        const target = doc.findPage(1);
        if (variant === "cropped") target.put("CropBox", [70, 130, 600, 850]);
        if (variant === "scaled") target.put("UserUnit", 2);
        addLink(doc, 1, { Dest: dest(doc, 1, "XYZ", 150, 700, 0) }, [150, 600, 250, 700]);
        addLink(doc, 1, { Dest: dest(doc, 1, "FitR", 150, 600, 250, 700) }, [150, 600, 250, 700]);
        const page = doc.loadPage(1);
        const [a, b, c, d, e, f] = page.getTransform();
        const apply = (x: number, y: number) => [a * x + c * y + e, b * x + d * y + f];
        const [first, second] = links(doc, 1);
        // MuPDF's own placing of the same link and point is the reference.
        const theirs = page.getLinks()[0].getBounds();
        first.bounds.forEach((v, i) => expect(v).toBeCloseTo(theirs[i], 3));
        apply(150, 700).forEach((v, i) => expect(first.at![i]).toBeCloseTo(v, 3));
        expect(second.at![0]).toBeCloseTo(theirs[0], 3);
        expect(second.at![1]).toBeCloseTo(theirs[1], 3);
      });
    }
  }

  it("keeps the given coordinate when the other is blank on a turned page", () => {
    const doc = blank(1, box, 90);
    addLink(doc, 0, { Dest: dest(doc, 0, "FitH", 700) });
    addLink(doc, 0, { Dest: dest(doc, 0, "XYZ", 150, null, null) });
    addLink(doc, 0, { Dest: dest(doc, 0, "XYZ", null, null, null) });
    // Turned a quarter, a height on the paper is a distance across the screen.
    expect(links(doc, 0).map((l) => l.at)).toEqual([[600, 0], [0, 100], null]);
  });
});

it("shrugs off missing and broken entries", () => {
  const doc = blank(1);
  addLink(doc, 0, { A: uriAction(doc, "https://example.com/") });
  const annots = doc.findPage(0).get("Annots");
  annots.push(doc.newNull());
  annots.push(doc.newIndirect(9999));
  annots.push(7);
  addLink(doc, 0, { Dest: doc.newIndirect(9999) });
  addLink(doc, 0, { Dest: [] });
  addLink(doc, 0, { Dest: [doc.newNull(), doc.newName("Fit")] });
  addLink(doc, 0, { Dest: [5, doc.newName("Fit")] });
  addLink(doc, 0, { Dest: doc.newName("nowhere") });
  addLink(doc, 0, { A: { S: doc.newName("GoTo") } });
  expect(links(doc, 0).map((l) => l.uri)).toEqual(["https://example.com/"]);

  root(doc).put("Outlines", doc.newIndirect(9999));
  expect(outline(doc)).toEqual([]);
});

describe("properties", () => {
  it("reads the Info dictionary and the document's features", () => {
    const doc = blank(2);
    doc.getTrailer().put(
      "Info",
      doc.addObject({
        Title: doc.newString("Report – é"),
        Author: doc.newString("A. Writer"),
        Subject: doc.newString("Testing"),
        Keywords: doc.newString("one, two"),
        Creator: doc.newString("Editor"),
        Producer: doc.newString(""),
        CreationDate: doc.newString("D:20240229133000+05'30'"),
        ModDate: doc.newString("yesterday"),
      }),
    );
    root(doc).put("MarkInfo", { Marked: true });
    root(doc).put("AcroForm", { Fields: [doc.addObject({ FT: doc.newName("Tx"), T: doc.newString("name") })] });
    expect(properties(reopen(doc))).toEqual({
      title: "Report – é",
      author: "A. Writer",
      subject: "Testing",
      keywords: "one, two",
      creator: "Editor",
      producer: null,
      created: "2024-02-29T13:30:00+05:30",
      modified: null,
      version: "1.7",
      pageCount: 2,
      encrypted: false,
      hasForm: true,
      tagged: true,
    });
  });

  it("copes without an Info dictionary", () => {
    const doc = blank(1);
    doc.getTrailer().delete("Info");
    root(doc).put("AcroForm", { Fields: [] });
    expect(properties(doc)).toMatchObject({ title: null, author: null, created: null, modified: null, encrypted: false, hasForm: false, tagged: false });
  });

  it("notices encryption and a version raised by the catalog", () => {
    const doc = mupdf.Document.openDocument(fixture("sample.pdf"), "application/pdf").asPDF()!;
    const locked = reopen(doc, "encrypt=aes-256,user-password=open,owner-password=own", "open");
    expect(properties(locked)).toMatchObject({ encrypted: true, pageCount: 6 });

    const newer = blank(1);
    root(newer).put("Version", newer.newName("2.0"));
    expect(properties(reopen(newer)).version).toBe("2.0");
  });

  it("parses PDF dates tolerantly", () => {
    const cases: [string, string | null][] = [
      ["D:20240131235959-08'00'", "2024-01-31T23:59:59-08:00"],
      ["D:20240131235959+0100", "2024-01-31T23:59:59+01:00"],
      ["D:20240131235959+01", "2024-01-31T23:59:59+01:00"],
      ["D:20240131235959Z", "2024-01-31T23:59:59Z"],
      ["D:20240131235959Z00'00'", "2024-01-31T23:59:59Z"],
      ["D:20240131235959", "2024-01-31T23:59:59"],
      ["20240131", "2024-01-31T00:00:00"],
      ["D:2024", "2024-01-01T00:00:00"],
      ["D:202406", "2024-06-01T00:00:00"],
      ["D:20000229", "2000-02-29T00:00:00"],
      ["D:20230229", null],
      ["D:20241301", null],
      ["D:20240101250000", null],
      ["Wed Jan 31 2024", null],
      ["", null],
    ];
    for (const [input, want] of cases) expect(parsePdfDate(input), input).toBe(want);
  });
});
