import { describe, expect, it } from "vitest";
import type { BookmarkPath, LinkTarget } from "../src/engine/edit-types";
import { addBookmark, addLink, deleteBookmark, deleteLink, editableLinks, moveBookmark, updateBookmark, updateLink } from "../src/engine/nav-edit";
import { links, outline, type OutlineNode } from "../src/engine/navigation";
import type { Rect } from "../src/engine/types";
import { fixture, mupdf, validatePdf } from "./helpers";

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = ReturnType<Doc["newNull"]>;

const LETTER: Rect = [0, 0, 612, 792];

function blank(pages = 3, box = LETTER, rotate: 0 | 90 | 180 | 270 = 0): Doc {
  const doc = new mupdf.PDFDocument();
  for (let i = 0; i < pages; i++) doc.insertPage(-1, doc.addPage(box, rotate, {}, ""));
  return doc;
}

const open = (bytes: Uint8Array) => mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;
const tier1 = () => open(fixture("tier1.pdf"));
const catalog = (doc: Doc) => doc.getTrailer().get("Root");

/** Save, check the file, and open it again. */
function saved(doc: Doc): Doc {
  const bytes = doc.saveToBuffer("").asUint8Array().slice();
  validatePdf(bytes);
  return open(bytes.slice());
}

const num = (o: Obj) => (o.isNull() ? null : o.asIndirect());

/** Every rule of the outline's structure, read from the raw objects. */
function checkTree(doc: Doc): void {
  const top = catalog(doc).get("Outlines");
  if (top.isNull()) return;
  expect(top.isIndirect()).toBe(true);
  const seen = new Set<number>([top.asIndirect()]);
  /** Returns how many items show under `parent` when it is open. */
  function walk(parent: Obj): number {
    let item = parent.get("First");
    let previous: Obj | null = null;
    let shown = 0;
    while (!item.isNull()) {
      expect(item.isIndirect()).toBe(true);
      expect(seen.has(item.asIndirect())).toBe(false);
      seen.add(item.asIndirect());
      expect(num(item.get("Parent"))).toBe(parent.asIndirect());
      expect(num(item.get("Prev"))).toBe(previous ? previous.asIndirect() : null);
      const below = walk(item);
      const count = item.get("Count");
      if (below === 0) expect(count.isNull()).toBe(true);
      else expect(Math.abs(count.asNumber())).toBe(below);
      shown += 1 + (!count.isNull() && count.asNumber() > 0 ? below : 0);
      previous = item;
      item = item.get("Next");
    }
    expect(num(parent.get("Last"))).toBe(previous ? previous.asIndirect() : null);
    if (!previous) expect(parent.get("First").isNull()).toBe(true);
    return shown;
  }
  const shown = walk(top);
  const count = top.get("Count");
  expect(count.isNull() ? 0 : count.asNumber()).toBe(shown);
}

const web = (uri: string): LinkTarget => ({ page: null, at: null, uri });
const to = (page: number, at: [number, number] | null = null): LinkTarget => ({ page, at, uri: null });

/** Titles with their nesting, for short comparisons. */
type Shape = string | [string, Shape[]];
const shape = (nodes: OutlineNode[]): Shape[] => nodes.map((n) => (n.children.length ? [n.title, shape(n.children)] : n.title));

const titles = ["Introduction", "Receiving", "Storage", "Picking", "Dispatch", "Index", "Example website"];

describe("bookmarks", () => {
  it("adds, renames, retargets, moves and deletes in the sample document", () => {
    const doc = tier1();
    const before = outline(doc);
    expect(before.map((n) => n.title)).toEqual(titles);

    addBookmark(doc, [2], 1, { title: "Freezer", target: to(4, [30, 50]) });
    checkTree(doc);
    expect(outline(doc)[2].children.map((n) => n.title)).toEqual(["Cold storage", "Freezer", "Dry storage"]);
    expect(outline(doc)[2].children[1]).toMatchObject({ page: 4, uri: null });
    expect(outline(doc)[2].children[1].at![0]).toBeCloseTo(30, 2);
    expect(outline(doc)[2].children[1].at![1]).toBeCloseTo(50, 2);

    updateBookmark(doc, [0], { title: "Начало – 中文 😀", target: web("https://example.org/a b") });
    checkTree(doc);
    expect(outline(doc)[0]).toMatchObject({ title: "Начало – 中文 😀", page: null, at: null, uri: "https://example.org/a%20b" });
    updateBookmark(doc, [0], { target: to(1) });
    expect(outline(doc)[0]).toMatchObject({ page: 1, at: null, uri: null });
    expect(catalog(doc).get("Outlines", "First", "A").isNull()).toBe(true);

    updateBookmark(doc, [2], { open: false });
    checkTree(doc);
    expect(catalog(doc).get("Outlines", "Count").asNumber()).toBe(7);
    updateBookmark(doc, [2], { open: true });
    checkTree(doc);
    expect(catalog(doc).get("Outlines", "Count").asNumber()).toBe(10);

    moveBookmark(doc, [2], [], 0);
    checkTree(doc);
    expect(outline(doc).map((n) => n.title).slice(0, 3)).toEqual(["Storage", "Начало – 中文 😀", "Receiving"]);
    expect(outline(doc)[0].children).toHaveLength(3);
    deleteBookmark(doc, [0]);
    checkTree(doc);

    const again = saved(doc);
    checkTree(again);
    expect(outline(again)).toEqual(outline(doc));
    expect(outline(again).slice(1)).toEqual(before.filter((_, i) => i !== 0 && i !== 2));
  });

  it("creates the outline, and empties it, in a document with none", () => {
    const doc = blank();
    expect(catalog(doc).get("Outlines").isNull()).toBe(true);
    addBookmark(doc, [], 99, { title: "  Only\none ", target: to(2) });
    checkTree(doc);
    expect(shape(outline(saved(doc)))).toEqual(["Only one"]);
    addBookmark(doc, [0], 0, { title: "Child", target: web("mailto:a@example.com") });
    checkTree(doc);
    expect(outline(doc)[0].open).toBe(true);
    deleteBookmark(doc, [0]);
    checkTree(doc);
    expect(outline(saved(doc))).toEqual([]);
  });

  it("refuses what it cannot do, changing nothing", () => {
    const doc = tier1();
    const before = outline(doc);
    const item = { title: "x", target: to(0) };
    expect(() => moveBookmark(doc, [2], [2], 0)).toThrow("into itself");
    expect(() => moveBookmark(doc, [2], [2, 0], 0)).toThrow("into itself");
    expect(() => moveBookmark(doc, [20], [], 0)).toThrow("cannot find that bookmark");
    expect(() => moveBookmark(doc, [0], [20], 0)).toThrow("cannot find that bookmark");
    expect(() => deleteBookmark(doc, [])).toThrow("cannot find that bookmark");
    expect(() => updateBookmark(doc, [0, 0], { title: "x" })).toThrow("cannot find that bookmark");
    expect(() => addBookmark(doc, [9], 0, item)).toThrow("cannot find that bookmark");
    expect(() => addBookmark(doc, [], 0.5, item)).toThrow("not a position");
    expect(() => addBookmark(doc, [], 0, { ...item, title: " " })).toThrow("must have a title");
    expect(() => addBookmark(doc, [], 0, { ...item, target: web("javascript:alert(1)") })).toThrow("only web and mail");
    expect(() => addBookmark(doc, [], 0, { ...item, target: to(99) })).toThrow("out of range");
    expect(() => updateBookmark(doc, [0], { title: "new", target: { page: null, at: null, uri: null } })).toThrow("Select a page");
    expect(outline(doc)).toEqual(before);
    expect(doc.hasUnsavedChanges()).toBe(false);
  });

  it("repairs loops, direct items and wrong counts when it writes", () => {
    const doc = blank();
    for (const title of ["A", "B"]) addBookmark(doc, [], 9, { title, target: to(0) });
    const a = catalog(doc).get("Outlines", "First");
    const b = a.get("Next");
    b.put("Next", a);
    a.put("First", a);
    b.put("Prev", b);
    catalog(doc).get("Outlines").put("Count", 40);
    // A child, and the outline dictionary itself, written in place rather than as objects.
    b.put("First", { Title: doc.newString("direct") });
    const top = catalog(doc).get("Outlines");
    catalog(doc).put("Outlines", { First: top.get("First"), Last: top.get("Last") });
    expect(shape(outline(doc))).toEqual(["A", ["B", ["direct"]]]);
    updateBookmark(doc, [1, 0], { title: "kept" });
    checkTree(doc);
    expect(shape(outline(saved(doc)))).toEqual(["A", ["B", ["kept"]]]);
  });

  it("stays within the depth that can be read back", () => {
    const doc = blank(1);
    const path: BookmarkPath = [];
    for (let i = 0; i < 64; i++) {
      addBookmark(doc, path, 0, { title: String(i), target: to(0) });
      path.push(0);
    }
    expect(() => addBookmark(doc, path, 0, { title: "deeper", target: to(0) })).toThrow("that many levels");
    addBookmark(doc, [], 1, { title: "other", target: to(0) });
    expect(() => moveBookmark(doc, [1], path, 0)).toThrow("that many levels");
    expect(() => moveBookmark(doc, [0], [1], 0)).toThrow("that many levels");
    checkTree(doc);
    // A file that already goes further is left alone.
    let last = catalog(doc).get("Outlines", "First");
    while (!last.get("First").isNull()) last = last.get("First");
    last.put("First", doc.addObject({ Title: doc.newString("too deep") }));
    expect(() => deleteBookmark(doc, [1])).toThrow("too many bookmarks");
  });

  interface Node {
    title: string;
    target: LinkTarget;
    open: boolean;
    children: Node[];
  }

  for (const seed of [1, 2, 3]) {
    it(`matches a plain tree through random edits (seed ${seed})`, () => {
      let state = seed;
      const random = (n: number) => {
        state = (state * 48271) % 2147483647;
        return state % n;
      };
      const doc = blank(4);
      const model: Node = { title: "", target: to(0), open: true, children: [] };
      const paths = (node: Node, path: BookmarkPath = []): BookmarkPath[] => node.children.flatMap((c, i) => [[...path, i], ...paths(c, [...path, i])]);
      const at = (path: BookmarkPath) => path.reduce((node, i) => node.children[i], model);
      const pick = <T>(list: T[]) => list[random(list.length)];
      const target = () => pick([to(random(4)), to(random(4), [random(600), random(700)]), web(`https://example.com/${random(100)}`)]);
      const title = () => `${pick(["a", "é", "Ω", "章"])}${random(1000)}`;
      const put = (parent: Node, index: number, node: Node) => {
        if (!parent.children.length) parent.open = true;
        parent.children.splice(Math.min(index, parent.children.length), 0, node);
      };
      const expected = (nodes: Node[]): unknown[] =>
        nodes.map((n) => ({
          title: n.title,
          page: n.target.page,
          at: n.target.at && [expect.closeTo(n.target.at[0], 2), expect.closeTo(n.target.at[1], 2)],
          uri: n.target.uri,
          open: n.open && n.children.length > 0,
          children: expected(n.children),
        }));

      for (let step = 0; step < 300; step++) {
        const all = paths(model);
        const action = all.length < 3 ? 0 : all.length > 40 ? 2 : random(4);
        if (action === 0) {
          const parent = pick([[], ...all]);
          const index = random(at(parent).children.length + 2);
          const item = { title: title(), target: target() };
          addBookmark(doc, parent, index, item);
          put(at(parent), index, { ...item, open: false, children: [] });
        } else if (action === 1) {
          const path = pick(all);
          const under = pick([[], ...all].filter((p) => !path.every((v, i) => p[i] === v)));
          const index = random(at(under).children.length + 2);
          const node = at(path);
          const from = at(path.slice(0, -1));
          const into = at(under);
          const had = into.children.length > 0;
          const was = into.open;
          moveBookmark(doc, path, under, index);
          from.children.splice(from.children.indexOf(node), 1);
          put(into, index, node);
          if (had) into.open = was;
        } else if (action === 2) {
          const path = pick(all);
          deleteBookmark(doc, path);
          at(path.slice(0, -1)).children.splice(path[path.length - 1], 1);
        } else {
          const path = pick(all);
          const patch = pick([{ title: title() }, { target: target() }, { open: random(2) === 0 }, { title: title(), target: target(), open: true }]);
          updateBookmark(doc, path, patch);
          const node = at(path);
          Object.assign(node, patch);
          if (!node.children.length) node.open = false;
        }
        // A bookmark left without children forgets that it was open.
        for (const p of paths(model)) if (!at(p).children.length) at(p).open = false;
        expect(outline(doc), `step ${step}`).toEqual(expected(model.children));
        checkTree(doc);
        if (step % 100 === 99) {
          const again = saved(doc);
          expect(outline(again)).toEqual(outline(doc));
          checkTree(again);
        }
      }
    }, 60_000);
  }
});

const close = (got: Rect, want: Rect) => got.forEach((v, i) => expect(v).toBeCloseTo(want[i], 2));

describe("links", () => {
  it("lists, adds, changes and deletes links in the sample document", () => {
    const doc = tier1();
    const read = links(doc, 0);
    expect(editableLinks(doc, 0)).toEqual(read.map((l, id) => ({ id, ...l })));

    addLink(doc, 0, [10, 20, 110, 40], to(2, [15, 25]));
    let list = editableLinks(doc, 0);
    expect(list).toHaveLength(3);
    close(list[2].bounds, [10, 20, 110, 40]);
    expect(list[2]).toMatchObject({ id: 2, page: 2, uri: null });
    expect(list[2].at![0]).toBeCloseTo(15, 2);
    expect(list[2].at![1]).toBeCloseTo(25, 2);
    const annots = doc.findPage(0).get("Annots");
    const added = annots.get(annots.length - 1);
    expect(added.get("Border").toString()).toContain("[0 0 0]");

    updateLink(doc, 0, list[2], { target: web("HTTP://example.com/x") });
    expect(added.get("Dest").isNull()).toBe(true);
    expect(editableLinks(doc, 0)[2]).toMatchObject({ page: null, uri: "HTTP://example.com/x" });
    updateLink(doc, 0, list[2], { target: to(1), bounds: [50, 60, 70, 80] });
    expect(added.get("A").isNull()).toBe(true);
    list = editableLinks(doc, 0);
    close(list[2].bounds, [50, 60, 70, 80]);
    expect(list[2]).toMatchObject({ page: 1, at: null });

    deleteLink(doc, 0, list[0]);
    expect(links(doc, 0)).toEqual([read[1], { bounds: list[2].bounds, page: 1, at: null, uri: null }]);
    const again = saved(doc);
    expect(links(again, 0)).toEqual(links(doc, 0));
  });

  it("skips annotations that are not listed", () => {
    const doc = blank(2);
    const page = doc.findPage(0);
    page.put("Annots", [
      doc.addObject({ Type: doc.newName("Annot"), Subtype: doc.newName("Square"), Rect: [0, 0, 9, 9] }),
      doc.addObject({ Type: doc.newName("Annot"), Subtype: doc.newName("Link"), Rect: [0, 0, 9, 9] }),
      null,
    ]);
    addLink(doc, 0, [10, 10, 20, 20], to(0, [1, 2]));
    addLink(doc, 0, [30, 30, 40, 40], to(1));
    deleteLink(doc, 0, editableLinks(doc, 0)[1]);
    expect(editableLinks(doc, 0).map((l) => l.page)).toEqual([0]);
    deleteLink(doc, 0, editableLinks(doc, 0)[0]);
    expect(editableLinks(doc, 0)).toEqual([]);
    expect(page.get("Annots").length).toBe(3);
  });

  const box: Rect = [50, 100, 650, 900];
  for (const rotate of [0, 90, 180, 270] as const) {
    for (const variant of ["plain", "cropped", "scaled"]) {
      it(`puts the area and the destination where asked on a ${variant} page turned ${rotate} degrees`, () => {
        const doc = blank(2, box, rotate);
        const page = doc.findPage(1);
        if (variant === "cropped") page.put("CropBox", [70, 130, 600, 850]);
        if (variant === "scaled") page.put("UserUnit", 2);
        addLink(doc, 1, [200, 80, 40, 30], to(1, [120, 45]));
        const again = saved(doc);
        const [link] = editableLinks(again, 1);
        close(link.bounds, [40, 30, 200, 80]);
        expect(link.at![0]).toBeCloseTo(120, 2);
        expect(link.at![1]).toBeCloseTo(45, 2);
        // MuPDF agrees about where the click area is.
        close(again.loadPage(1).getLinks()[0].getBounds() as Rect, [40, 30, 200, 80]);
        updateLink(again, 1, link, { bounds: [5, 6, 50, 60] });
        close(links(again, 1)[0].bounds, [5, 6, 50, 60]);
      });
    }
  }

  it("accepts only web and mail addresses", () => {
    const doc = blank(1);
    const area: Rect = [1, 1, 50, 50];
    for (const uri of ["javascript:alert(1)", "file:///c:/x", "ftp://example.com", "example.com", "https://", "mailto:", "https://a\nb", ""]) {
      expect(() => addLink(doc, 0, area, web(uri)), uri).toThrow("A link can open only web and mail addresses.");
    }
    expect(() => addLink(doc, 0, area, { page: null, at: null, uri: null })).toThrow("Select a page");
    expect(() => addLink(doc, 0, area, { page: 0, at: null, uri: "https://a.example" })).toThrow("cannot go to both");
    expect(() => addLink(doc, 0, [1, 1, 1, 9], to(0))).toThrow("must have an area");
    expect(() => addLink(doc, 0, [1, NaN, 5, 9], to(0))).toThrow("must have an area");
    expect(() => addLink(doc, 1, area, to(0))).toThrow("out of range");
    expect(doc.findPage(0).get("Annots").isNull()).toBe(true);
    addLink(doc, 0, area, web(" https://example.com/é?q=%20 "));
    addLink(doc, 0, area, web("mailto:a@example.com"));
    expect(links(saved(doc), 0).map((l) => l.uri)).toEqual(["https://example.com/%C3%A9?q=%20", "mailto:a@example.com"]);
  });

  it("refuses a link that is no longer where it was listed", () => {
    const doc = blank(1);
    addLink(doc, 0, [1, 1, 50, 50], to(0));
    addLink(doc, 0, [60, 60, 90, 90], to(0));
    const [first, second] = editableLinks(doc, 0);
    deleteLink(doc, 0, first);
    const message = "The page changed. Select the link again.";
    expect(() => deleteLink(doc, 0, first)).toThrow(message);
    expect(() => deleteLink(doc, 0, second)).toThrow(message);
    expect(() => updateLink(doc, 0, first, { bounds: [1, 1, 2, 2] })).toThrow(message);
    expect(links(doc, 0)).toHaveLength(1);
  });
});
