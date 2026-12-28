import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { COVER } from "../src/engine/portfolio-cover";
import type { PortfolioInfo } from "../src/engine/types";
import { makePdf, mupdf, t, validatePdf } from "./helpers";

type PDFObject = InstanceType<typeof mupdf.PDFObject>;
type PDFDocument = InstanceType<typeof mupdf.PDFDocument>;

const bytes = (text: string) => new TextEncoder().encode(text);
const words = (data: Uint8Array) => new TextDecoder().decode(data);
const png = () => {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 8, 6], false);
  pixmap.clear(128);
  return pixmap.asPNG().slice();
};

/** A file specification written by hand, as another program might. */
function spec(doc: PDFDocument, name: string, content: string, extra: (spec: PDFObject) => void = () => {}) {
  const params = doc.newDictionary();
  params.put("Size", content.length);
  params.put("CreationDate", doc.newString("D:20240102030405Z"));
  params.put("ModDate", doc.newString("D:20240203040506+01'00'"));
  const stream = doc.addStream(content, { Type: "EmbeddedFile", Params: params });
  const files = doc.newDictionary();
  files.put("F", stream);
  files.put("UF", stream);
  const out = doc.newDictionary();
  out.put("Type", "Filespec");
  out.put("F", doc.newString(name));
  out.put("UF", doc.newString(name));
  out.put("EF", files);
  extra(out);
  return doc.addObject(out);
}

/** A portfolio built object by object: a schema with every kind of column, a sort, folders, collection items, a thumbnail and a name tree split over two leaves. */
function handMade(): Uint8Array {
  const doc = mupdf.Document.openDocument(makePdf([t("F1", 14, 72, 72, "Cover")]), "application/pdf").asPDF()!;
  const catalog = doc.getTrailer().get("Root");
  const str = (s: string) => doc.newString(s);

  const image = doc.addImage(new mupdf.Image(png()));
  const item = doc.newDictionary();
  const subitem = doc.newDictionary();
  subitem.put("Type", "CollectionSubitem");
  subitem.put("D", str("Quarterly figures"));
  subitem.put("P", str("Re: "));
  item.put("Type", "CollectionItem");
  item.put("subject", subitem);
  item.put("sent", str("D:20230506070809Z"));
  item.put("count", 3);
  const a = spec(doc, "report.txt", "report body", (s) => {
    s.put("CI", item);
    s.put("Desc", str("The report"));
    s.put("Thumb", image);
  });
  const b = spec(doc, "Grüße 漢.csv", "a,b");
  const c = spec(doc, "deep.txt", "deep");
  const d = spec(doc, "lost.txt", "lost");

  const leaf = (pairs: [string, PDFObject][]) => {
    const names = doc.newArray();
    for (const [key, value] of pairs) {
      names.push(str(key));
      names.push(value);
    }
    const limits = doc.newArray();
    limits.push(str(pairs[0][0]));
    limits.push(str(pairs[pairs.length - 1][0]));
    return doc.addObject({ Names: names, Limits: limits });
  };
  const tree = doc.addObject({ Kids: [leaf([["<1>Grüße 漢.csv", b], ["<2>deep.txt", c]]), leaf([["<9>lost.txt", d], ["report.txt", a]])] });
  catalog.put("Names", { EmbeddedFiles: tree });

  const root = doc.addObject({ Type: "Folder", ID: 0, Name: str("Root") });
  const one = doc.addObject({ Type: "Folder", ID: 1, Name: str("Ünterlagen"), Parent: root, Desc: str("Papers") });
  const two = doc.addObject({ Type: "Folder", ID: 2, Name: str("Inside"), Parent: one });
  const three = doc.addObject({ Type: "Folder", ID: 3, Name: str("Empty"), Parent: root });
  root.put("Child", one);
  one.put("Child", two);
  one.put("Next", three);

  const field = (Subtype: string, name: string, O: number, more: Record<string, unknown> = {}) => ({ Type: "CollectionField", Subtype, N: str(name), O, ...more });
  catalog.put("Collection", {
    Type: "Collection",
    Schema: {
      Type: "CollectionSchema",
      size: field("Size", "Bytes", 8),
      subject: field("S", "Subject", 1, { E: true }),
      sent: field("D", "Sent", 2),
      count: field("N", "Count", 3, { V: false }),
      file: field("F", "File", 4),
      about: field("Desc", "About", 5),
      made: field("CreationDate", "Created", 6),
      changed: field("ModDate", "Changed", 7),
      packed: field("CompressedSize", "Packed", 9),
    },
    D: str("report.txt"),
    View: "T",
    Sort: { Type: "CollectionSort", S: ["sent", "subject"], A: [false, true] },
    Folders: root,
  });
  return doc.saveToBuffer("").asUint8Array().slice();
}

function opened(data: Uint8Array) {
  const engine = createEngine(mupdf);
  engine.open(data);
  return engine;
}
/** Save, check the file is sound, and open it again. */
function reopened(engine: ReturnType<typeof createEngine>) {
  const data = engine.save().bytes!;
  validatePdf(data);
  return { engine: opened(data), data };
}
const load = (data: Uint8Array) => mupdf.Document.openDocument(data, "application/pdf").asPDF()!;
const file = (info: PortfolioInfo, name: string) => {
  const found = info.files.find((f) => f.name === name);
  if (!found) throw new Error(`no ${name} among ${info.files.map((f) => f.name)}`);
  return found;
};
const content = (engine: ReturnType<typeof createEngine>, name: string) => words(engine.portfolioFileBytes([file(engine.portfolio(), name).id])[0]);

/** The keys of the name tree, leaf by leaf, checking the order and the limits the standard asks for. */
function treeKeys(doc: PDFDocument): Uint8Array[] {
  const out: Uint8Array[] = [];
  const walk = (node: PDFObject, top: boolean) => {
    const own: Uint8Array[] = [];
    const names = node.get("Names");
    for (let i = 0; names.isArray() && i < names.length; i += 2) own.push(names.get(i).asByteString());
    const before = out.length;
    out.push(...own);
    const kids = node.get("Kids");
    for (let i = 0; kids.isArray() && i < kids.length; i++) walk(kids.get(i), false);
    if (!top) {
      expect(node.get("Limits", 0).asByteString()).toEqual(out[before]);
      expect(node.get("Limits", 1).asByteString()).toEqual(out[out.length - 1]);
    }
  };
  walk(doc.getTrailer().get("Root", "Names", "EmbeddedFiles"), true);
  const hex = out.map((k) => Buffer.from(k).toString("hex"));
  expect(hex).toEqual([...hex].sort());
  return out;
}

describe("reading a portfolio", () => {
  it("reads the columns, sort, view, folders, files and their values", () => {
    const engine = opened(handMade());
    const info = engine.portfolio();
    expect(info.isPortfolio).toBe(true);
    expect(info.view).toBe("tiles");
    expect(info.schema.map((f) => [f.name, f.kind])).toEqual([
      ["Subject", "text"],
      ["Sent", "date"],
      ["Count", "number"],
      ["File", "fileName"],
      ["About", "description"],
      ["Created", "created"],
      ["Changed", "modified"],
      ["Bytes", "size"],
      ["Packed", "compressedSize"],
    ]);
    expect(info.schema[0].editable).toBe(true);
    expect(info.schema[2].visible).toBe(false);
    expect(info.sort).toEqual([{ key: "sent", ascending: false }, { key: "subject", ascending: true }]);
    expect(info.folders.map((f) => [f.id, f.name, f.parent, f.description])).toEqual([
      [1, "Ünterlagen", null, "Papers"],
      [2, "Inside", 1, ""],
      [3, "Empty", null, ""],
    ]);
    expect(info.files.map((f) => [f.name, f.folder])).toEqual([
      ["Grüße 漢.csv", 1],
      ["deep.txt", 2],
      // A key naming no folder there is puts the file at the top.
      ["lost.txt", null],
      ["report.txt", null],
    ]);
    const report = file(info, "report.txt");
    expect(info.initial).toBe(report.id);
    expect(report).toMatchObject({
      description: "The report",
      size: 11,
      created: "2024-01-02T03:04:05.000Z",
      modified: "2024-02-03T03:05:06.000Z",
      hasThumbnail: true,
      values: { subject: { value: "Quarterly figures", prefix: "Re: " }, sent: { value: "2023-05-06T07:08:09.000Z" }, count: { value: 3 } },
    });
    expect(report.compressedSize).toBeGreaterThan(0);
    expect(content(engine, "Grüße 漢.csv")).toBe("a,b");
    expect([...engine.portfolioThumbnail(report.id)!.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(engine.portfolioThumbnail(file(info, "deep.txt").id)).toBeNull();
  });

  it("gives an ordinary PDF the usual columns and says it is no portfolio", () => {
    const engine = opened(makePdf([""]));
    const info = engine.portfolio();
    expect(info.isPortfolio).toBe(false);
    expect(info.files).toEqual([]);
    expect(info.schema.map((f) => f.kind)).toEqual(["fileName", "description", "size", "modified"]);
    expect(() => engine.portfolioAddFiles([{ name: "a.txt", bytes: bytes("a") }], null)).toThrow("not a portfolio");
  });
});

describe("changing a portfolio", () => {
  it("adds, renames, describes, sets values, replaces and removes, through save and reopen", () => {
    let engine = opened(handMade());
    engine.portfolioAddFiles([{ name: "new ☃.txt", bytes: bytes("snow") }, { name: "report.txt", bytes: bytes("second") }], null);
    engine.portfolioAddFiles([{ name: "../../x/nested.pdf", bytes: makePdf([""]) }], 2);
    ({ engine } = reopened(engine));
    let info = engine.portfolio();
    expect(file(info, "new ☃.txt").mimeType).toBe("text/plain");
    expect(file(info, "report (2).txt").folder).toBeNull();
    expect(file(info, "nested.pdf")).toMatchObject({ folder: 2, mimeType: "application/pdf" });
    expect(content(engine, "new ☃.txt")).toBe("snow");

    // The first document follows the file through a rename.
    engine.portfolioRenameFile(file(info, "report.txt").id, "Bericht ü.txt");
    engine.portfolioSetDetails(file(engine.portfolio(), "Bericht ü.txt").id, {
      description: "Neu",
      values: { subject: "Other", sent: "2025-01-01T00:00:00.000Z", count: 2.5 },
    });
    ({ engine } = reopened(engine));
    info = engine.portfolio();
    const renamed = file(info, "Bericht ü.txt");
    expect(info.initial).toBe(renamed.id);
    expect(renamed.description).toBe("Neu");
    expect(renamed.values).toEqual({ subject: { value: "Other", prefix: "Re: " }, sent: { value: "2025-01-01T00:00:00.000Z" }, count: { value: 2.5 } });
    expect(() => engine.portfolioSetDetails(renamed.id, { values: { count: "many" } })).toThrow("must have a number");
    expect(() => engine.portfolioRenameFile(renamed.id, "NEW ☃.TXT")).toThrow("already a file");

    engine.portfolioReplaceFile(renamed.id, { bytes: bytes("replaced contents") });
    ({ engine } = reopened(engine));
    const replaced = file(engine.portfolio(), "Bericht ü.txt");
    expect(replaced).toMatchObject({ size: 17, created: "2024-01-02T03:04:05.000Z", hasThumbnail: false, description: "Neu" });
    expect(content(engine, "Bericht ü.txt")).toBe("replaced contents");

    engine.portfolioRemove([replaced.id]);
    const saved = reopened(engine);
    expect(saved.engine.portfolio().files.map((f) => f.name)).not.toContain("Bericht ü.txt");
    expect(saved.engine.portfolio().initial).toBeNull();
    // Removed for good: the contents are nowhere in the file.
    const doc = load(saved.data);
    for (let n = 1; n < doc.countObjects(); n++) {
      const object = doc.newIndirect(n);
      if (object.isStream()) expect(words(object.readStream().asUint8Array())).not.toContain("replaced contents");
    }
  });

  it("writes both F and UF, the keys in byte order, and folder marks", () => {
    const engine = opened(handMade());
    engine.portfolioAddFiles([{ name: "Ωmega.txt", bytes: bytes("o") }], 1);
    engine.portfolioAddFiles([{ name: "aardvark.txt", bytes: bytes("a") }, { name: "<3>trick.txt", bytes: bytes("t") }], null);
    const { data, engine: again } = reopened(engine);
    const doc = load(data);
    const keys = treeKeys(doc).map((k) => (k[0] === 0xfe ? new TextDecoder("utf-16be").decode(k) : words(k)));
    expect(keys).toContain("<1>Ωmega.txt");
    // A top-level name that looks like a folder's mark is given the root's.
    expect(keys).toContain("<0><3>trick.txt");
    expect(file(again.portfolio(), "<3>trick.txt").folder).toBeNull();
    const names = doc.getTrailer().get("Root", "Names", "EmbeddedFiles", "Names");
    for (let i = 1; i < names.length; i += 2) {
      const entry = names.get(i);
      expect(entry.get("F").asString()).toBe(entry.get("UF").asString());
      expect(entry.get("Type").asName()).toBe("Filespec");
    }
    const omega = keys.indexOf("<1>Ωmega.txt") * 2 + 1;
    const stream = names.get(omega).get("EF", "F");
    expect(stream.get("Type").asName()).toBe("EmbeddedFile");
    expect(stream.get("Params", "Size").asNumber()).toBe(1);
    expect(stream.get("Params", "CheckSum").isString()).toBe(true);
  });

  it("adds, renames, moves and removes folders, with the links the folder tree needs", () => {
    let engine = opened(handMade());
    engine.portfolioAddFolder("Archive", null);
    engine.portfolioAddFolder("2024", 4);
    expect(() => engine.portfolioAddFolder("ARCHIVE", null)).toThrow("already a folder");
    expect(() => engine.portfolioAddFolder("a/b", null)).toThrow("cannot contain");
    engine.portfolioRenameFolder(4, "Older ö");
    expect(() => engine.portfolioMove([], [1], 2)).toThrow("into itself");
    engine.portfolioMove([file(engine.portfolio(), "report.txt").id], [1], 5);
    let saved = reopened(engine);
    engine = saved.engine;
    let info = engine.portfolio();
    expect(info.folders.map((f) => [f.id, f.name, f.parent])).toEqual([
      [3, "Empty", null],
      [4, "Older ö", null],
      [5, "2024", 4],
      [1, "Ünterlagen", 5],
      [2, "Inside", 1],
    ]);
    expect(file(info, "report.txt").folder).toBe(5);
    expect(file(info, "deep.txt").folder).toBe(2);
    expect(info.initial).toBe(file(info, "report.txt").id);

    const doc = load(saved.data);
    const catalog = doc.getTrailer().get("Root");
    const root = catalog.get("Collection", "Folders");
    expect(root.isIndirect()).toBe(true);
    const walk = (parent: PDFObject) => {
      for (let node = parent.get("Child"); node.isDictionary(); node = node.get("Next")) {
        expect(node.get("Parent").asIndirect()).toBe(parent.asIndirect());
        expect(node.get("ID").isNumber()).toBe(true);
        expect(node.get("Name").isString()).toBe(true);
        walk(node);
      }
    };
    walk(root);
    expect(catalog.get("Extensions", "ADBE", "ExtensionLevel").asNumber()).toBe(3);

    // A folder goes with everything in it.
    engine.portfolioRemove([], [4]);
    saved = reopened(engine);
    info = saved.engine.portfolio();
    expect(info.folders.map((f) => f.id)).toEqual([3]);
    expect(info.files.map((f) => f.name)).toEqual(["lost.txt"]);
    saved.engine.portfolioRemove([], [3]);
    expect(load(saved.engine.save().bytes!).getTrailer().get("Root", "Collection", "Folders").isNull()).toBe(true);
  });

  it("changes the columns, sort, view and first document", () => {
    let engine = opened(handMade());
    const before = engine.portfolio().schema;
    const subject = before[0];
    const count = before[2];
    engine.portfolioSetSchema([{ name: "Priority", kind: "number", visible: true, editable: true }, { ...count, kind: "text" }, { ...subject, name: "Topic", visible: false }, before[3]]);
    ({ engine } = reopened(engine));
    let info = engine.portfolio();
    expect(info.schema.map((f) => [f.key, f.name, f.kind, f.visible])).toEqual([
      ["f1", "Priority", "number", true],
      ["count", "Count", "text", false],
      ["subject", "Topic", "text", false],
      ["file", "File", "fileName", true],
    ]);
    // The number became text; the removed date column took its values with it; the sort lost it too.
    expect(file(info, "report.txt").values).toEqual({ count: { value: "3" }, subject: { value: "Quarterly figures", prefix: "Re: " } });
    expect(info.sort).toEqual([{ key: "subject", ascending: true }]);
    const item = engine.save().bytes!;
    const doc = load(item);
    const names = doc.getTrailer().get("Root", "Names", "EmbeddedFiles", "Names");
    for (let i = 1; i < names.length; i += 2) expect(names.get(i).get("CI", "sent").isNull()).toBe(true);

    engine.portfolioSetSort([{ key: "f1", ascending: false }]);
    engine.portfolioSetView("hidden");
    engine.portfolioSetInitial(file(engine.portfolio(), "deep.txt").id);
    ({ engine } = reopened(engine));
    info = engine.portfolio();
    expect(info.sort).toEqual([{ key: "f1", ascending: false }]);
    expect(info.view).toBe("hidden");
    expect(info.initial).toBe(file(info, "deep.txt").id);
    engine.portfolioSetInitial(null);
    expect(engine.portfolio().initial).toBeNull();
  });

  it("sets columns, a sort by a new one, and the view as one step", () => {
    let engine = opened(handMade());
    const before = engine.portfolio();
    engine.portfolioSetSchema([...before.schema, { key: "f1", name: "Owner", kind: "text", visible: true, editable: true }], [{ key: "f1", ascending: false }], "hidden");
    const after = engine.portfolio();
    expect([after.sort, after.view, after.schema.at(-1)!.name]).toEqual([[{ key: "f1", ascending: false }], "hidden", "Owner"]);
    engine.undo();
    expect(engine.portfolio()).toEqual(before);
    engine.redo();
    ({ engine } = reopened(engine));
    expect([engine.portfolio().sort, engine.portfolio().view]).toEqual([[{ key: "f1", ascending: false }], "hidden"]);
  });

  it("undoes each change as one step", () => {
    const engine = opened(handMade());
    const start = engine.portfolio();
    const changes = [
      () => engine.portfolioAddFiles([{ name: "a.txt", bytes: bytes("a") }, { name: "b.txt", bytes: bytes("b") }], 1),
      () => engine.portfolioRemove([engine.portfolio().files[0].id], [2]),
      () => engine.portfolioAddFolder("More", null),
      () => engine.portfolioSetSchema(engine.portfolio().schema.slice(0, 2)),
      () => engine.portfolioSetView("details"),
      () => engine.portfolioUnmake(),
    ];
    for (const run of changes) {
      const before = engine.portfolio();
      run();
      expect(engine.portfolio()).not.toEqual(before);
      engine.undo();
      expect(engine.portfolio()).toEqual(before);
      engine.redo();
    }
    for (let i = 0; i < changes.length; i++) engine.undo();
    expect(engine.portfolio()).toEqual(start);
  });
});

describe("making portfolios", () => {
  it("makes one from files, with a cover listing them", () => {
    const made = createEngine(mupdf).portfolioCreate(
      [
        { name: "plan.pdf", bytes: makePdf([t("F1", 14, 72, 72, "The plan")]) },
        { name: "Résumé 履歴.txt", bytes: bytes("cv") },
        { name: "photo.png", bytes: png() },
        { name: "plan.pdf", bytes: makePdf([""]) },
      ],
      "Project files",
    );
    const { pages, text } = validatePdf(made);
    expect(pages).toBe(1);
    expect(text[0]).toContain("Project files");
    expect(text[0]).toContain("It contains 4 files");
    expect(text[0]).toContain("Résumé 履歴.txt");
    expect(made.length).toBeLessThan(200_000);
    let engine = opened(made);
    const info = engine.portfolio();
    expect(info.isPortfolio).toBe(true);
    expect(info.view).toBe("details");
    expect(info.files.map((f) => f.name).sort()).toEqual(["Résumé 履歴.txt", "photo.png", "plan (2).pdf", "plan.pdf"]);
    expect(load(engine.portfolioFileBytes([file(info, "plan.pdf").id])[0]).countPages()).toBe(1);

    // The cover is kept in step with the files, until someone makes it their own.
    engine.portfolioRenameFile(file(info, "photo.png").id, "site.png");
    let saved = reopened(engine);
    expect(validatePdf(saved.data).text[0]).toContain("site.png");
    expect(validatePdf(saved.data).text[0]).not.toContain("photo.png");
    engine = saved.engine;
    const doc = load(saved.data);
    const contents = doc.findPage(0).get("Contents");
    expect(contents.get(COVER).asString()).toBe("Project files");
    contents.delete(COVER);
    engine = opened(doc.saveToBuffer("").asUint8Array().slice());
    engine.portfolioRemove([file(engine.portfolio(), "site.png").id]);
    saved = reopened(engine);
    expect(validatePdf(saved.data).text[0]).toContain("site.png");
  });

  it("turns a PDF with attachments into a portfolio and back", () => {
    const source = load(makePdf([t("F1", 14, 72, 72, "Body"), ""]));
    source.insertEmbeddedFile("one.txt", spec(source, "one.txt", "1"));
    let engine = opened(source.saveToBuffer("").asUint8Array().slice());
    engine.portfolioMake();
    expect(() => engine.portfolioMake()).toThrow("already");
    engine.portfolioAddFolder("Box", null);
    engine.portfolioAddFiles([{ name: "one.txt", bytes: bytes("2") }], 1);
    let saved = reopened(engine);
    expect(saved.engine.portfolio().files.map((f) => [f.name, f.folder])).toEqual([["one.txt", 1], ["one.txt", null]]);
    // The user's own first page is left as it was.
    expect(validatePdf(saved.data).text[0]).toContain("Body");

    saved.engine.portfolioUnmake();
    saved = reopened(saved.engine);
    engine = saved.engine;
    expect(engine.portfolio()).toMatchObject({ isPortfolio: false, folders: [] });
    expect(engine.attachments().map((a) => a.name)).toEqual(["one.txt", "one.txt"]);
    const catalog = load(saved.data).getTrailer().get("Root");
    expect(catalog.get("Collection").isNull()).toBe(true);
    expect(catalog.get("PageMode").asName()).toBe("UseAttachments");
    expect(treeKeys(load(saved.data)).map((k) => (k[0] === 0xfe ? new TextDecoder("utf-16be").decode(k) : words(k)))).toEqual(["Box - one.txt", "one.txt"]);
  });

  it("stays quick with 500 files, split over the leaves of the name tree", () => {
    const engine = createEngine(mupdf);
    const files = Array.from({ length: 500 }, (_, i) => ({ name: `file ${String(499 - i).padStart(3, "0")}.txt`, bytes: bytes(`number ${499 - i}`) }));
    let start = performance.now();
    const made = engine.portfolioCreate(files);
    engine.open(made);
    expect(engine.portfolio().files).toHaveLength(500);
    engine.portfolioAddFiles([{ name: "extra.txt", bytes: bytes("x") }], null);
    engine.portfolioRenameFile(file(engine.portfolio(), "file 250.txt").id, "zzz.txt");
    expect(performance.now() - start).toBeLessThan(15_000);
    start = performance.now();
    engine.portfolio();
    expect(performance.now() - start).toBeLessThan(1_000);
    const { data } = reopened(engine);
    const doc = load(data);
    expect(doc.getTrailer().get("Root", "Names", "EmbeddedFiles", "Kids").length).toBeGreaterThan(1);
    expect(treeKeys(doc)).toHaveLength(501);
    const ids = engine.portfolio().files.map((f) => f.id);
    expect(engine.portfolioFileBytes(ids)).toHaveLength(501);
    expect(validatePdf(data).text[0]).toContain("and 477 more");
  }, 60_000);

  it("holds to the document's protection", () => {
    const source = load(handMade());
    const locked = source.saveToBuffer("encrypt=aes-256,owner-password=o,permissions=-3904").asUint8Array().slice();
    const engine = opened(locked);
    expect(engine.portfolio().files).toHaveLength(4);
    expect(() => engine.portfolioFileBytes([engine.portfolio().files[0].id])).toThrow("has protection");
    expect(() => engine.portfolioAddFiles([{ name: "a", bytes: bytes("a") }], null)).toThrow("has protection");
  });
});
