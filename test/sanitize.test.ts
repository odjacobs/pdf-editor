import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";
import type { HiddenItem, HiddenKind } from "../src/engine/protect-types";
import { everything, inspect, remove, removeWithNotes, REMOVAL_LEAVES_TRACES, useMupdf } from "../src/engine/sanitize";
import { fixture, mupdf, validatePdf } from "./helpers";

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = InstanceType<typeof mupdf.PDFObject>;

/** As the engine saves when an edit leaves traces. */
const SAVE = "garbage=4,compress=yes,objstms=yes";
const ORDER = everything();

beforeAll(() => useMupdf(mupdf));

const open = (bytes: Uint8Array) => mupdf.Document.openDocument(bytes, "application/pdf") as Doc;
const save = (doc: Doc, options = SAVE) => doc.saveToBuffer(options).asUint8Array().slice();
const of = (items: HiddenItem[], kind: HiddenKind) => items.find((i) => i.kind === kind);

/** The file as it is, and every stream in it decompressed: found by reading the bytes, not through MuPDF. */
const layersCache = new WeakMap<Uint8Array, Buffer[]>();
function layersOf(bytes: Uint8Array): Buffer[] {
  const had = layersCache.get(bytes);
  if (had) return had;
  const raw = Buffer.from(bytes);
  const out = [raw];
  const text = raw.toString("latin1");
  const start = /stream\r?\n/g;
  for (let m = start.exec(text); m; m = start.exec(text)) {
    const from = m.index + m[0].length;
    const to = text.indexOf("endstream", from);
    if (to < 0) break;
    const data = raw.subarray(from, to);
    try {
      out.push(zlib.inflateSync(data));
    } catch {
      try {
        out.push(zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH }));
      } catch {
        // Not compressed this way: it is searched as part of the raw file.
      }
    }
    start.lastIndex = to + 9;
  }
  layersCache.set(bytes, out);
  return out;
}

/** Whether the word is anywhere in the file: as it is, in hexadecimal, or as UTF-16, raw or inside any stream. */
function has(bytes: Uint8Array, word: string): boolean {
  const plain = Buffer.from(word, "latin1");
  const wide = Buffer.from(word, "utf16le").swap16();
  const forms = [plain, wide];
  for (const b of [plain, wide]) forms.push(Buffer.from(b.toString("hex")), Buffer.from(b.toString("hex").toUpperCase()));
  return layersOf(bytes).some((layer) => forms.some((form) => layer.includes(form)));
}

function picture(bytes: Uint8Array, index = 0) {
  const doc = open(bytes);
  const page = doc.loadPage(index);
  const pixmap = page.toPixmap([1, 0, 0, 1, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true);
  const out = { width: pixmap.getWidth(), height: pixmap.getHeight(), data: pixmap.getPixels().slice() };
  pixmap.destroy();
  page.destroy();
  doc.destroy();
  return out;
}

/** How many colour values differ between two pictures of a page. */
function differing(a: ReturnType<typeof picture>, b: ReturnType<typeof picture>): number {
  expect([a.width, a.height]).toEqual([b.width, b.height]);
  let n = 0;
  for (let i = 0; i < a.data.length; i++) if (Math.abs(a.data[i] - b.data[i]) > 2) n++;
  return n;
}

function samePictures(before: Uint8Array, after: Uint8Array) {
  const pages = open(before).countPages();
  for (let i = 0; i < pages; i++) expect(differing(picture(before, i), picture(after, i)), "page " + (i + 1)).toBe(0);
}

/** What every inspect result must be like, whatever it found. */
function wellFormed(items: HiddenItem[]) {
  const kinds = items.map((i) => i.kind);
  expect(kinds).toEqual(ORDER.filter((k) => kinds.includes(k)));
  for (const found of items) {
    expect(found.examples.length, found.kind).toBeLessThanOrEqual(5);
    for (const line of found.examples) {
      expect(line.length, line).toBeLessThanOrEqual(80);
      expect(line, found.kind).not.toMatch(/[\r\n]/);
    }
    if (found.pages) {
      expect(found.pages.length).toBeLessThanOrEqual(50);
      expect(found.pages).toEqual([...new Set(found.pages)].sort((a, b) => a - b));
    }
  }
}

/** Inspect, remove, inspect again, save as the engine does, check the file, and inspect what was saved. */
function run(bytes: Uint8Array, kinds: HiddenKind[]) {
  const doc = open(bytes);
  const before = inspect(doc);
  wellFormed(before);
  const untouched = save(doc, "");
  const result = removeWithNotes(doc, kinds);
  expect(result.needsFullRewrite).toBe(true);
  expect(Object.keys(result.removed)).toEqual(ORDER.filter((k) => kinds.includes(k)));
  const after = inspect(doc);
  wellFormed(after);
  const out = save(doc);
  doc.destroy();
  const { text } = validatePdf(out);
  const reopened = open(out);
  const saved = inspect(reopened);
  wellFormed(saved);
  reopened.destroy();
  return { before, removed: result.removed, notes: result.notes, after, saved, out, text: text.join("\n"), untouched };
}

// ---- Documents made for the tests ------------------------------------------

function blank() {
  const doc = new mupdf.PDFDocument() as Doc;
  // A font that says how wide its characters are, and (F2) one of the standard fonts as many files have it: without.
  const helvetica = new mupdf.Font("Helvetica");
  const widths: number[] = [];
  for (let code = 32; code < 127; code++) widths.push(Math.round(helvetica.advanceGlyph(helvetica.encodeCharacter(code), 0) * 1000));
  const font = doc.addObject({
    Type: doc.newName("Font"), Subtype: doc.newName("Type1"), BaseFont: doc.newName("Helvetica"), Encoding: doc.newName("WinAnsiEncoding"),
    FirstChar: 32, LastChar: 126, Widths: widths,
  });
  const bare = doc.addObject({ Type: doc.newName("Font"), Subtype: doc.newName("Type1"), BaseFont: doc.newName("Helvetica"), Encoding: doc.newName("WinAnsiEncoding") });
  const addPage = (content: string, resources: Record<string, unknown> = {}, box = [0, 0, 612, 792]) => {
    const all = { Font: { F1: font, F2: bare }, ...resources };
    doc.insertPage(-1, doc.addPage(box as [number, number, number, number], 0, doc.addObject(all), content));
    return doc.findPage(doc.countPages() - 1);
  };
  const image = (shade: number) => {
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 8, 8], false);
    pixmap.clear(shade);
    return doc.addImage(new mupdf.Image(pixmap));
  };
  const form = (content: string, extra: Record<string, unknown> = {}) =>
    doc.addStream(content, { Type: doc.newName("XObject"), Subtype: doc.newName("Form"), BBox: [0, 0, 400, 100], Resources: { Font: { F1: font } }, ...extra });
  const script = (source: string, extra: Record<string, unknown> = {}) => doc.addObject({ S: doc.newName("JavaScript"), JS: doc.newString(source), ...extra });
  const finish = () => save(doc, "compress=yes");
  return { doc, font, bare, addPage, image, form, script, finish, root: doc.getTrailer().get("Root") as Obj };
}

function hiddenTextDoc(): Uint8Array {
  const { doc, font, bare, addPage, image, form, finish } = blank();
  // A scan: a picture over the whole page with its text behind it, invisible.
  addPage(
    [
      "q 612 0 0 792 0 0 cm /Im1 Do Q",
      "BT 3 Tr /F1 12 Tf 72 700 Td (OCRSECRET alpha) Tj 0 -20 Td (OCRSECRET beta) Tj ET",
      "BT 0 Tr /F1 12 Tf 72 100 Td (Stamped visible) Tj ET",
    ].join("\n"),
    { XObject: { Im1: image(230) } },
  );
  addPage(
    [
      "BT /F1 12 Tf 72 720 Td (Visible two) Tj ET",
      "BT /F1 12 Tf -500 700 Td (OFFPAGESECRET) Tj ET",
      "q 0 0 10 10 re W n BT /F1 12 Tf 300 300 Td (CLIPSECRET) Tj ET Q",
      "BT /F1 12 Tf 72 500 Td 3 Tr (MIDSECRET ) Tj 0 Tr (after one) Tj ET",
      "BT /F2 12 Tf 72 460 Td 3 Tr (BARESECRET ) Tj 0 Tr (after two) Tj ET",
      "BT /F1 12 Tf 72 420 Td 14 TL 3 Tr (QUOTESECRET ) ' 0 Tr (after three) Tj ET",
      "q BT 7 Tr /F1 12 Tf 72 380 Td (MODESEVENSECRET) Tj ET Q",
      "q BT 7 Tr /F1 60 Tf 72 300 Td (SHOWN) Tj ET 0 0 1 rg 0 0 612 792 re f Q",
      "BT /F1 12 Tf -20 150 Td (PARTLYOUT stays) Tj ET",
      // A font whose glyphs are drawings shows whatever the render mode says.
      "BT 3 Tr /T3 30 Tf 300 600 Td (AAA) Tj 0 Tr ET",
      // A picture written into the content, with bytes in it that look like operators.
      "q 40 0 0 40 400 500 cm BI /W 4 /H 4 /BPC 8 /CS /G ID Q Q EI Q 3 Tr ab\nEI Q",
      "BT /F1 12 Tf 300 450 Td (after the picture) Tj ET",
    ].join("\n"),
    {
      Font: {
        F1: font, F2: bare,
        T3: doc.addObject({
          Type: doc.newName("Font"), Subtype: doc.newName("Type3"), FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
          CharProcs: { sq: doc.addStream("1000 0 d0 100 0 700 700 re f", {}) }, Encoding: { Type: doc.newName("Encoding"), Differences: [65, doc.newName("sq")] },
          FirstChar: 65, LastChar: 65, Widths: [1000], Resources: {},
        }),
      },
    },
  );
  const own = form("BT 3 Tr /F1 12 Tf 10 10 Td (FORMSECRET) Tj ET BT 0 Tr /F1 12 Tf 10 30 Td (Form visible) Tj ET");
  const shared = form("BT /F1 12 Tf 10 10 Td (SHAREDWORDS) Tj ET");
  addPage(
    [
      "q 1 0 0 1 72 700 cm /FA Do Q q 1 0 0 1 72 640 cm /FA Do Q",
      "q 1 0 0 1 72 560 cm /FB Do Q",
      "q 3 Tr 1 0 0 1 72 500 cm /FB Do Q",
      "BT /F1 12 Tf 72 400 Td (Page three) Tj ET",
    ].join("\n"),
    { XObject: { FA: own, FB: shared } },
  );
  addPage("q 1 0 0 1 72 560 cm /FB Do Q", { XObject: { FB: shared } });
  // Two pages drawn by the same stream.
  const twice = doc.addStream("BT /F1 12 Tf 72 700 Td (Drawn twice) Tj 3 Tr 0 -20 Td (SAMESTREAMSECRET) Tj ET", {});
  addPage("").put("Contents", twice);
  addPage("").put("Contents", [twice]);
  // A font of the kind that writes two bytes to a character, as the text behind scans often is.
  const wide = new mupdf.Font("Helvetica");
  const coded = (words: string) => "<" + [...words].map((c) => wide.encodeCharacter(c).toString(16).padStart(4, "0")).join("") + ">";
  addPage("BT /W1 12 Tf 72 700 Td 3 Tr [" + coded("WIDE") + " -250 " + coded("SECRET ") + "] TJ 0 Tr " + coded("wide tail") + " Tj ET", { Font: { W1: doc.addFont(wide), F1: font } });
  return finish();
}

function layersDoc(): Uint8Array {
  const { doc, font, addPage, image, form, finish, root } = blank();
  const group = (name: string) => doc.addObject({ Type: doc.newName("OCG"), Name: doc.newString(name) });
  const off = group("OFFLAYERNAME");
  const on = group("ONLAYERNAME");
  // Shown only when the layer that is on is off: so, hidden.
  const rule = doc.addObject({ Type: doc.newName("OCMD"), OCGs: [on], P: doc.newName("AllOff") });
  // Shown when the layer that is off is off: so, shown.
  const shownRule = doc.addObject({ Type: doc.newName("OCMD"), VE: [doc.newName("Not"), off] });
  const page = addPage(
    [
      "BT /F1 12 Tf 72 720 Td (Always here) Tj ET",
      "/OC /Off BDC BT /F1 12 Tf 72 680 Td (LAYERSECRET) Tj ET 1 0 0 rg 72 600 100 40 re f q 50 0 0 50 300 600 cm /ImOff Do Q EMC",
      "/OC /On BDC BT /F1 12 Tf 72 560 Td (On layer words) Tj ET EMC",
      "/OC /Rule BDC BT /F1 12 Tf 72 520 Td (RULESECRET) Tj ET EMC",
      "/OC /ShownRule BDC BT /F1 12 Tf 72 480 Td (Rule shown words) Tj ET EMC",
      "q 50 0 0 50 400 400 cm /ImOC Do Q",
      "q 1 0 0 1 72 340 cm /FormOC Do Q",
      "0 g BT /F2 12 Tf 72 300 Td (same line ) Tj /OC /Off BDC (INLINESECRET ) Tj EMC (tail words) Tj ET",
      "72 200 50 50 re f",
    ].join("\n"),
    {
      XObject: {
        ImOff: image(40),
        ImOC: image(80),
        FormOC: form("BT /F1 12 Tf 0 0 Td (FORMLAYERSECRET) Tj ET", { OC: off }),
        ImShown: image(120),
      },
      Properties: { Off: off, On: on, Rule: rule, ShownRule: shownRule },
    },
  );
  page.get("Resources", "XObject", "ImOC").put("OC", off);
  const note = doc.addObject({
    Type: doc.newName("Annot"), Subtype: doc.newName("Text"), Rect: [500, 700, 520, 720], Contents: doc.newString("ANNOTLAYERSECRET"), OC: off,
  });
  // A square whose own drawing has a part on the hidden layer.
  const look = form("/OC /Off BDC BT /F1 12 Tf 2 2 Td (APLAYERSECRET) Tj ET 1 0 0 rg 0 0 40 40 re f EMC 0 0 1 rg 10 10 20 20 re f", {
    BBox: [0, 0, 40, 40], Resources: { Font: { F1: font }, Properties: { Off: off } },
  });
  const square = doc.addObject({ Type: doc.newName("Annot"), Subtype: doc.newName("Square"), Rect: [450, 100, 490, 140], F: 4, AP: { N: look } });
  page.put("Annots", [note, square]);
  root.put("OCProperties", { OCGs: [off, on], D: { Order: [off, on], OFF: [off] } });
  return finish();
}

function scriptsDoc(): Uint8Array {
  const { doc, addPage, script, finish, root } = blank();
  const page = addPage("BT /F1 12 Tf 72 720 Td (Scripts page) Tj ET");
  root.put("OpenAction", script("app.alert('OPENSECRET');", { Next: { S: doc.newName("GoTo"), D: [page, doc.newName("Fit")] } }));
  root.put("AA", { WC: { S: doc.newName("JavaScript"), JS: doc.addStream("console.println('CLOSESECRET');", {}) } });
  root.put("Names", { JavaScript: { Names: [doc.newString("init"), script("var NAMEDSECRET = 1;")] } });
  page.put("AA", { O: script("PAGEOPENSECRET();") });
  const link = (y: number, action: Record<string, unknown>) =>
    doc.addObject({ Type: doc.newName("Annot"), Subtype: doc.newName("Link"), Rect: [72, y, 200, y + 14], Border: [0, 0, 0], A: action });
  const field = doc.addObject({
    Type: doc.newName("Annot"), Subtype: doc.newName("Widget"), FT: doc.newName("Tx"), T: doc.newString("total"), Rect: [72, 400, 200, 420], P: page,
    AA: { C: script("CALCSECRET();"), F: script("FORMATSECRET();"), V: script("VALIDATESECRET();"), K: script("KEYSECRET();") },
  });
  page.put("Annots", [
    link(600, { S: doc.newName("GoToR"), F: doc.newString("OTHERFILESECRET.pdf"), D: [0, doc.newName("Fit")] }),
    link(580, { S: doc.newName("URI"), URI: doc.newString("https://example.com/keep") }),
    link(560, { S: doc.newName("Launch"), F: doc.newString("LAUNCHSECRET.exe") }),
    link(540, { S: doc.newName("SubmitForm"), F: { FS: doc.newName("URL"), F: doc.newString("https://example.com/SUBMITSECRET") } }),
    link(520, { S: doc.newName("ImportData"), F: doc.newString("IMPORTSECRET.fdf") }),
    link(500, { S: doc.newName("URI"), URI: doc.newString("javascript:URISECRET()") }),
    field,
  ]);
  root.put("AcroForm", { Fields: [field], CO: [field] });
  const outlines = doc.addObject({ Type: doc.newName("Outlines") });
  const first = doc.addObject({ Title: doc.newString("Runs a script"), Parent: outlines, A: script("BOOKMARKSECRET();") });
  const second = doc.addObject({ Title: doc.newString("Goes to a page"), Parent: outlines, Dest: [page, doc.newName("Fit")] });
  first.put("Next", second);
  second.put("Prev", first);
  outlines.put("First", first);
  outlines.put("Last", second);
  outlines.put("Count", 2);
  root.put("Outlines", outlines);
  // A script that nothing known leads to.
  root.put("SomethingElse", { Deep: script("STRAYSECRET();") });
  return finish();
}

function metadataDoc(): Uint8Array {
  const { doc, addPage, image, finish, root } = blank();
  const xmp = (word: string) =>
    doc.addStream('<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><dc:title>' + word + "</dc:title></x:xmpmeta><?xpacket end=\"w\"?>", {
      Type: doc.newName("Metadata"), Subtype: doc.newName("XML"),
    });
  const picture = image(200);
  const page = addPage("BT /F1 12 Tf 72 720 Td (Metadata page) Tj ET q 100 0 0 100 72 500 cm /Im1 Do Q", { XObject: { Im1: picture } });
  doc.getTrailer().put(
    "Info",
    doc.addObject({
      Title: doc.newString("TITLESECRET"), Author: doc.newString("AUTHORSECRET"), Subject: doc.newString("SUBJECTSECRET"),
      Keywords: doc.newString("KEYWORDSECRET"), Creator: doc.newString("CREATORSECRET"), CreationDate: doc.newString("D:20250102030405Z"),
    }),
  );
  root.put("Metadata", xmp("XMPSECRET"));
  page.put("Metadata", xmp("PAGEXMPSECRET"));
  picture.put("Metadata", xmp("IMAGEXMPSECRET"));
  return finish();
}

function leftoversDoc(): Uint8Array {
  const { doc, addPage, finish, root } = blank();
  const page = addPage("BT /F1 12 Tf 72 720 Td (VERSIONSECRET old words) Tj ET");
  root.put("PieceInfo", { SomeProgram: { LastModified: doc.newString("D:20250102030405Z"), Private: { Note: doc.newString("PIECESECRET") } } });
  page.put("PieceInfo", { OtherProgram: { Private: doc.newString("PAGEPIECESECRET") } });
  page.put("LastModified", doc.newString("D:20250102030405Z"));
  root.put("SpiderInfo", { V: 1, C: [doc.newString("SPIDERSECRET")] });
  root.put("Collection", { Type: doc.newName("Collection"), D: doc.newString("COLLECTIONSECRET") });
  const first = finish();
  // Saved again the way that keeps the earlier version inside the file.
  const again = open(first);
  again.findPage(0).get("Contents").writeStream("BT /F1 12 Tf 72 720 Td (New words) Tj ET");
  const second = save(again, "incremental");
  again.destroy();
  return second;
}

function commentsDoc(): { bytes: Uint8Array; bare: Uint8Array } {
  const { doc, addPage, finish } = blank();
  const pageObject = addPage("BT /F1 12 Tf 72 720 Td (Commented page) Tj ET");
  pageObject.put("Annots", [
    doc.addObject({ Type: doc.newName("Annot"), Subtype: doc.newName("Link"), Rect: [72, 715, 200, 735], Border: [0, 0, 0], A: { S: doc.newName("URI"), URI: doc.newString("https://example.com/") } }),
  ]);
  const bare = finish();
  const page = doc.loadPage(0);
  const note = page.createAnnotation("Text");
  note.setRect([300, 600, 320, 620]);
  note.setContents("COMMENTSECRET one");
  note.setAuthor("AUTHORSECRET");
  note.update();
  const mark = page.createAnnotation("Highlight");
  mark.setQuadPoints([[72, 60, 200, 60, 72, 76, 200, 76]]);
  mark.setContents("COMMENTSECRET two");
  mark.update();
  const words = page.createAnnotation("FreeText");
  words.setRect([72, 300, 300, 340]);
  words.setContents("FREETEXTSECRET");
  words.update();
  const reply = page.createAnnotation("Text");
  reply.setRect([300, 560, 320, 580]);
  reply.setContents("REPLYSECRET");
  reply.getObject().put("IRT", note.getObject());
  reply.update();
  const popup = doc.addObject({ Type: doc.newName("Annot"), Subtype: doc.newName("Popup"), Rect: [330, 600, 500, 700], Parent: note.getObject(), Contents: doc.newString("POPUPSECRET") });
  note.getObject().put("Popup", popup);
  const when = new Date("2026-01-15T12:00:00Z");
  const pinned = doc.addObject({
    Type: doc.newName("Annot"), Subtype: doc.newName("FileAttachment"), Rect: [400, 400, 420, 420], Contents: doc.newString("PINNOTESECRET"),
    FS: doc.addEmbeddedFile("pinned.txt", "text/plain", new TextEncoder().encode("PINNEDSECRET in a file"), when, when, false),
  });
  const list = doc.findPage(0).get("Annots");
  list.push(popup);
  list.push(pinned);
  return { bytes: finish(), bare };
}

function thumbnailDoc(): Uint8Array {
  const { addPage, image, finish } = blank();
  addPage("BT /F1 12 Tf 72 720 Td (Page with a thumbnail) Tj ET").put("Thumb", image(99));
  addPage("BT /F1 12 Tf 72 720 Td (Page without) Tj ET");
  return finish();
}

const countImages = (bytes: Uint8Array) => {
  const doc = open(bytes);
  let n = 0;
  for (let i = 1; i < doc.countObjects(); i++) {
    const o = doc.newIndirect(i);
    if (o.isStream() && o.get("Subtype").asName() === "Image") n++;
  }
  doc.destroy();
  return n;
};

// ---- Tests -----------------------------------------------------------------

describe("the fixtures", () => {
  it("tier1.pdf: everything it has is found, with the right counts", () => {
    const doc = open(fixture("tier1.pdf"));
    const calls: number[] = [];
    const found = inspect(doc, (done, total) => {
      expect(total).toBe(6);
      calls.push(done);
    });
    wellFormed(found);
    expect(calls).toEqual([1, 2, 3, 4, 5, 6]);
    expect(found.map((i) => [i.kind, i.count])).toEqual([
      ["metadata", 3],
      ["attachments", 1],
      ["bookmarks", 9],
      ["hiddenLayers", 1],
      ["links", 2],
    ]);
    expect(of(found, "metadata")!.examples).toEqual(["Title: Warehouse handbook", "Author: Test Author", "Producer: MuPDF " + /MuPDF ([\d.]+)/.exec(of(found, "metadata")!.examples[2])![1]]);
    expect(of(found, "attachments")!.examples).toEqual(["stock.csv (25 bytes)"]);
    expect(of(found, "bookmarks")!.examples[0]).toBe("Introduction");
    expect(of(found, "hiddenLayers")!.examples[0]).toBe("\u{201c}Grid\u{201d}: 1 piece of content on 1 page");
    expect(of(found, "hiddenLayers")!.pages).toEqual([0]);
    expect(of(found, "links")!.examples.sort()).toEqual(["Locations in this document: 1 link", "example.com: 1 link"]);
    expect(of(found, "links")!.pages).toEqual([0]);
    // Inspecting changed nothing.
    expect(doc.hasUnsavedChanges()).toBe(false);
    doc.destroy();
  });

  it("tier1.pdf: each kind is removed on its own and the rest stays", () => {
    const bytes = fixture("tier1.pdf");
    for (const kind of ["metadata", "attachments", "bookmarks", "hiddenLayers", "links"] as HiddenKind[]) {
      const r = run(bytes, [kind]);
      const count = of(r.before, kind)!.count;
      expect(r.removed, kind).toEqual({ [kind]: count });
      expect(of(r.after, kind), kind).toBeUndefined();
      expect(of(r.saved, kind), kind).toBeUndefined();
      // The other kinds are as they were.
      expect(r.saved.map((i) => [i.kind, i.count])).toEqual(r.before.filter((i) => i.kind !== kind).map((i) => [i.kind, i.count]));
      expect(r.text).toContain("Every pallet is counted");
      expect(r.text).toContain("NOTE LAYER TEXT");
      samePictures(bytes, r.out);
    }
  });

  it("tier1.pdf: what was removed is no longer in the saved file", () => {
    const bytes = fixture("tier1.pdf");
    for (const word of ["Warehouse handbook", "Test Author", "stock.csv", "pallet,count", "Cold storage", "Grid", "Notes", "example.com/"]) expect(has(bytes, word), word).toBe(true);
    const metadata = run(bytes, ["metadata"]).out;
    for (const word of ["Warehouse handbook", "Test Author", "/Producer", "/Author"]) expect(has(metadata, word), word).toBe(false);
    const reopened = open(metadata);
    expect(reopened.getTrailer().get("Info").isDictionary()).toBe(true);
    expect(reopened.getTrailer().get("Info").resolve().toString()).toBe("<<>>");
    expect(reopened.getTrailer().get("Root", "Info").isNull()).toBe(true);
    expect(reopened.getTrailer().get("ID").isNull()).toBe(doc0HasNoId(bytes));
    const attachments = run(bytes, ["attachments"]).out;
    for (const word of ["stock.csv", "pallet,count", "EmbeddedFile"]) expect(has(attachments, word), word).toBe(false);
    const bookmarks = run(bytes, ["bookmarks"]).out;
    for (const word of ["Cold storage", "Dry storage", "Example website", "/Outlines"]) expect(has(bookmarks, word), word).toBe(false);
    const layers = run(bytes, ["hiddenLayers"]).out;
    for (const word of ["Grid", "Notes", "/OCProperties", "320 380 200 40 re"]) expect(has(layers, word), word).toBe(false);
    const links = run(bytes, ["links"]).out;
    expect(has(links, "/Link")).toBe(false);
  });

  it("tier1.pdf: sanitized in one step, nothing is left and the pages look the same", () => {
    const bytes = fixture("tier1.pdf");
    const r = run(bytes, everything());
    expect(r.removed).toEqual({
      metadata: 3, attachments: 1, bookmarks: 9, comments: 0, formFields: 0, hiddenText: 0, hiddenLayers: 1, scripts: 0, links: 2, thumbnails: 0, leftovers: 0,
    });
    expect(r.notes).toEqual([]);
    expect(r.after).toEqual([]);
    expect(r.saved).toEqual([]);
    samePictures(bytes, r.out);
    for (const word of ["Warehouse handbook", "stock.csv", "Cold storage", "Grid", "example.com/", "/URI", "/Annots"]) expect(has(r.out, word), word).toBe(false);
    expect(r.text).toContain("Chapter 4: Picking");
    expect(r.text).toContain("NOTE LAYER TEXT");
    expect(r.text).toContain("Visit example.com");
  });

  it("sample.pdf: only MuPDF's own name is found, and removed", () => {
    const bytes = fixture("sample.pdf");
    const r = run(bytes, everything());
    expect(r.before.map((i) => [i.kind, i.count])).toEqual([["metadata", 1]]);
    expect(r.before[0].examples[0]).toMatch(/^Producer: MuPDF/);
    expect(r.saved).toEqual([]);
    expect(has(r.out, "/Producer")).toBe(false);
    samePictures(bytes, r.out);
    expect(r.text).toBe(validatePdf(bytes).text.join("\n"));
  });

  it("form.pdf: fields are flattened and look as they did", () => {
    // Filled in first, so that there is something to keep.
    const filled = open(fixture("form.pdf"));
    const page = filled.loadPage(0);
    for (const widget of page.getWidgets()) {
      if (widget.getName() === "name") widget.setTextValue("Ada Lovelace");
      widget.update();
    }
    const bytes = save(filled, "");
    filled.destroy();

    const r = run(bytes, ["formFields"]);
    expect(of(r.before, "formFields")).toEqual({
      kind: "formFields", count: 6, pages: [0],
      examples: ["name (text)", "notes (text)", "agree (check box)", "size (radio button)", "colour (list)"],
    });
    expect(r.removed).toEqual({ formFields: 6 });
    expect(of(r.after, "formFields")).toBeUndefined();
    expect(r.saved.filter((i) => i.kind !== "metadata")).toEqual([]);
    expect(differing(picture(bytes), picture(r.out))).toBe(0);
    // What the fields showed is page content now; the fields themselves are gone.
    expect(r.text).toContain("Ada Lovelace");
    expect(r.text).toContain("cannot change");
    for (const word of ["/AcroForm", "/Widget", "/FT", "(colour)", "(notes)"]) expect(has(r.out, word), word).toBe(false);
    const reopened = open(r.out);
    expect(reopened.getTrailer().get("Root", "AcroForm").isNull()).toBe(true);
    expect(reopened.loadPage(0).getWidgets().length).toBe(0);
    reopened.destroy();
  });

  it("form.pdf: sanitized in one step", () => {
    const bytes = fixture("form.pdf");
    const r = run(bytes, everything());
    expect(r.saved).toEqual([]);
    expect(differing(picture(bytes), picture(r.out))).toBe(0);
    expect(r.text).toContain("cannot change");
  });
});

/** Whether the file has no /ID to begin with (then none is expected afterwards either). */
function doc0HasNoId(bytes: Uint8Array): boolean {
  const doc = open(bytes);
  const none = doc.getTrailer().get("ID").isNull();
  doc.destroy();
  return none;
}

describe("metadata", () => {
  it("finds /Info and every XMP packet, and removes them from the file", () => {
    const bytes = metadataDoc();
    const secrets = ["TITLESECRET", "AUTHORSECRET", "SUBJECTSECRET", "KEYWORDSECRET", "CREATORSECRET", "XMPSECRET", "PAGEXMPSECRET", "IMAGEXMPSECRET", "20250102030405"];
    for (const word of secrets) expect(has(bytes, word), word).toBe(true);
    const r = run(bytes, ["metadata"]);
    // Six entries of /Info, MuPDF's Producer, the document's packet, and one each on a page and a picture.
    expect(of(r.before, "metadata")!.count).toBe(10);
    expect(of(r.before, "metadata")!.examples).toEqual([
      "Title: TITLESECRET", "Author: AUTHORSECRET", "Subject: SUBJECTSECRET",
      expect.stringMatching(/^XMP metadata of the document \(\d+ bytes\)$/), "XMP metadata on 2 other objects (pages, images)",
    ]);
    expect(r.removed).toEqual({ metadata: 10 });
    expect(of(r.after, "metadata")).toBeUndefined();
    expect(r.saved).toEqual([]);
    for (const word of [...secrets, "/Metadata", "xpacket", "/Producer", "/Title", "/CreationDate"]) expect(has(r.out, word), word).toBe(false);
    // The raw file too, without decompressing anything.
    const raw = Buffer.from(r.out).toString("latin1");
    for (const word of [...secrets, "xpacket", "Producer"]) expect(raw.includes(word), word).toBe(false);
    const reopened = open(r.out);
    expect(reopened.getTrailer().get("Info").resolve().toString()).toBe("<<>>");
    reopened.destroy();
    samePictures(bytes, r.out);
    expect(r.text).toContain("Metadata page");
  });

  it("a page's metadata is also a leftover, and goes with either", () => {
    const r = run(metadataDoc(), ["leftovers"]);
    expect(of(r.before, "leftovers")).toMatchObject({ count: 1, pages: [0] });
    expect(of(r.before, "leftovers")!.examples).toEqual(["Metadata on 1 page", "The program cannot count unused objects here. A full save removes them."]);
    expect(r.removed).toEqual({ leftovers: 1 });
    expect(of(r.saved, "leftovers")).toBeUndefined();
    expect(of(r.saved, "metadata")!.count).toBe(9);
    expect(has(r.out, "PAGEXMPSECRET")).toBe(false);
    expect(has(r.out, "IMAGEXMPSECRET")).toBe(true);
  });
});

describe("comments and attachments", () => {
  it("removes comments with their pop-ups and replies, and what they drew", () => {
    const { bytes, bare } = commentsDoc();
    const secrets = ["COMMENTSECRET", "AUTHORSECRET", "FREETEXTSECRET", "REPLYSECRET", "POPUPSECRET", "PINNOTESECRET", "PINNEDSECRET", "pinned.txt"];
    for (const word of secrets) expect(has(bytes, word), word).toBe(true);
    // The comments show on the page to begin with.
    expect(differing(picture(bytes), picture(bare))).toBeGreaterThan(0);
    const r = run(bytes, ["comments"]);
    expect(of(r.before, "comments")).toMatchObject({ count: 5, pages: [0] });
    expect(of(r.before, "comments")!.examples[0]).toBe("Text by AUTHORSECRET: COMMENTSECRET one");
    expect(of(r.before, "comments")!.examples[1]).toMatch(/^Highlight( by .+)?: COMMENTSECRET two$/);
    expect(of(r.before, "attachments")).toEqual({ kind: "attachments", count: 1, pages: [0], examples: ["pinned.txt (22 bytes), attached to page 1"] });
    expect(of(r.before, "links")!.count).toBe(1);
    expect(r.removed).toEqual({ comments: 5 });
    expect(of(r.after, "comments")).toBeUndefined();
    // The pinned file was a comment too; the link is not one.
    expect(r.saved.map((i) => [i.kind, i.count])).toEqual([["metadata", 1], ["links", 1]]);
    for (const word of [...secrets, "/Popup", "/Highlight", "/FreeText"]) expect(has(r.out, word), word).toBe(false);
    expect(differing(picture(bare), picture(r.out))).toBe(0);
    expect(r.text).toContain("Commented page");
  });

  it("removing attachments takes the pinned file and leaves the other comments", () => {
    const { bytes } = commentsDoc();
    const r = run(bytes, ["attachments"]);
    expect(r.removed).toEqual({ attachments: 1 });
    expect(of(r.saved, "attachments")).toBeUndefined();
    expect(of(r.saved, "comments")!.count).toBe(4);
    for (const word of ["PINNEDSECRET", "pinned.txt", "PINNOTESECRET"]) expect(has(r.out, word), word).toBe(false);
    expect(has(r.out, "COMMENTSECRET")).toBe(true);
  });
});

describe("hidden text", () => {
  const secrets = ["OCRSECRET", "OFFPAGESECRET", "CLIPSECRET", "MIDSECRET", "BARESECRET", "QUOTESECRET", "MODESEVENSECRET", "FORMSECRET", "SAMESTREAMSECRET"];
  const kept = ["Stamped visible", "Visible two", "after one", "after two", "after three", "SHOWN", "PARTLYOUT stays", "Form visible", "SHAREDWORDS", "Page three", "Drawn twice", "after the picture"];

  it("finds invisible text, text off the page and text clipped away, in pages and forms", () => {
    const bytes = hiddenTextDoc();
    const doc = open(bytes);
    const found = of(inspect(doc), "hiddenText")!;
    doc.destroy();
    // Page 1: two lines behind the scan. Page 2: six. Page 3: one in a form drawn twice, and a form drawn once
    // invisibly. Pages 5 and 6: one each, from the stream they share. Page 7: one.
    expect(found.count).toBe(14);
    expect(found.pages).toEqual([0, 1, 2, 4, 5, 6]);
    expect(found.examples).toEqual([
      "Possibly scan search text (1 page). Without it, you cannot search the scan.",
      "Page 1, invisible: OCRSECRET alpha",
      "Page 1, invisible: OCRSECRET beta",
      "Page 2, outside the page: OFFPAGESECRET",
      "Page 2, cut off by a clip path: CLIPSECRET",
    ]);
  });

  it("removes it from the content and leaves everything else where it was", () => {
    const bytes = hiddenTextDoc();
    for (const word of [...secrets, ...kept]) expect(has(bytes, word), word).toBe(true);
    const calls: number[] = [];
    const doc = open(bytes);
    expect(remove(doc, ["hiddenText"], (done, total) => calls.push(done / total))).toEqual({ hiddenText: 14 });
    expect(calls).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => n / 7));
    doc.destroy();

    const r = run(bytes, ["hiddenText"]);
    expect(r.removed).toEqual({ hiddenText: 14 });
    expect(r.notes).toEqual([]);
    expect(of(r.after, "hiddenText")).toBeUndefined();
    expect(of(r.saved, "hiddenText")).toBeUndefined();
    for (const word of secrets) expect(has(r.out, word), word).toBe(false);
    for (const word of kept) {
      expect(has(r.out, word), word).toBe(true);
      // (MuPDF does not read out text that starts off the page.)
      if (word !== "PARTLYOUT stays") expect(r.text, word).toContain(word);
    }
    // Invisible text never showed, so nothing may look different: not even the words that followed it on a line.
    samePictures(bytes, r.out);
    // The text in the two-byte font is not searchable as bytes: by what MuPDF reads out of the pages.
    const before = validatePdf(bytes).text.join("\n");
    expect(before).toContain("WIDE SECRET wide tail");
    expect(r.text).toContain("wide tail");
    expect(r.text).not.toContain("SECRET");
    expect(r.text.match(/Drawn twice/g)!.length).toBe(2);
    // The form drawn both ways is still drawn where it showed, and no longer where it did not.
    expect(r.text.match(/SHAREDWORDS/g)!.length).toBe(2);
    expect(validatePdf(bytes).text.join("\n").match(/SHAREDWORDS/g)!.length).toBe(3);
  });

  it("without MuPDF's font widths, text before visible text on a line stays and is reported", () => {
    const bytes = hiddenTextDoc();
    useMupdf(null as never);
    try {
      const doc = open(bytes);
      const result = removeWithNotes(doc, ["hiddenText"]);
      expect(result.removed).toEqual({ hiddenText: 13 });
      expect(result.notes.length).toBe(1);
      expect(result.notes[0]).toMatch(/^The program did not remove 1 piece of hidden text/);
      const left = of(inspect(doc), "hiddenText")!;
      expect(left.count).toBe(1);
      expect(left.examples[0]).toBe("1 piece of text will stay, because visible text is on the same line");
      const out = save(doc);
      doc.destroy();
      expect(has(out, "BARESECRET")).toBe(true);
      expect(has(out, "MIDSECRET")).toBe(false);
      samePictures(bytes, out);
    } finally {
      useMupdf(mupdf);
    }
  });
});

describe("hidden layers", () => {
  const secrets = ["LAYERSECRET", "RULESECRET", "FORMLAYERSECRET", "INLINESECRET", "ANNOTLAYERSECRET", "APLAYERSECRET", "OFFLAYERNAME", "ONLAYERNAME"];
  const kept = ["Always here", "On layer words", "Rule shown words", "same line", "tail words"];

  it("finds the layers that are off and what they hold", () => {
    const doc = open(layersDoc());
    const found = inspect(doc);
    doc.destroy();
    expect(of(found, "hiddenLayers")).toEqual({
      kind: "hiddenLayers", count: 1, pages: [0],
      examples: [
        "\u{201c}OFFLAYERNAME\u{201d}: 6 pieces of content on 1 page",
        "1 piece of content that a layer rule hides",
        "Then you cannot turn layers on or off. The remaining content always shows.",
      ],
    });
    expect(of(found, "hiddenText")).toBeUndefined();
  });

  it("removes their content, and the layers, without changing what shows", () => {
    const bytes = layersDoc();
    for (const word of [...secrets, ...kept]) expect(has(bytes, word), word).toBe(true);
    expect(countImages(bytes)).toBe(3);
    const before = validatePdf(bytes).text.join("\n");
    for (const word of secrets) expect(before, word).not.toContain(word);
    const r = run(bytes, ["hiddenLayers"]);
    expect(r.removed).toEqual({ hiddenLayers: 1 });
    expect(r.notes).toEqual([]);
    expect(of(r.after, "hiddenLayers")).toBeUndefined();
    // The note on the hidden layer went with it; the square, of which only a part was hidden, stays.
    expect(r.saved.filter((i) => i.kind !== "metadata").map((i) => [i.kind, i.count])).toEqual([["comments", 1]]);
    for (const word of [...secrets, "/OCProperties", "/OCGs", "/OFF", "/VE", "/AllOff"]) expect(has(r.out, word), word).toBe(false);
    for (const word of kept) expect(r.text, word).toContain(word);
    for (const word of secrets) expect(r.text, word).not.toContain(word);
    // The two pictures only hidden layers drew are gone; the one nothing draws is not this kind's business.
    expect(countImages(r.out)).toBe(1);
    samePictures(bytes, r.out);
  });

  it("leaves layers alone when none is off", () => {
    const doc = open(fixture("tier1.pdf"));
    doc.getTrailer().get("Root", "OCProperties", "D").delete("OFF");
    expect(of(inspect(doc), "hiddenLayers")).toBeUndefined();
    expect(remove(doc, ["hiddenLayers"])).toEqual({ hiddenLayers: 0 });
    expect(doc.getTrailer().get("Root", "OCProperties").isDictionary()).toBe(true);
    doc.destroy();
  });
});

describe("scripts", () => {
  const secrets = [
    "OPENSECRET", "CLOSESECRET", "NAMEDSECRET", "PAGEOPENSECRET", "OTHERFILESECRET", "LAUNCHSECRET", "SUBMITSECRET", "IMPORTSECRET", "URISECRET",
    "CALCSECRET", "FORMATSECRET", "VALIDATESECRET", "KEYSECRET", "BOOKMARKSECRET", "STRAYSECRET",
  ];

  it("finds scripts and the other actions that run by themselves, and says where", () => {
    const doc = open(scriptsDoc());
    const found = inspect(doc);
    doc.destroy();
    const scripts = of(found, "scripts")!;
    expect(scripts.count).toBe(15);
    expect(scripts.pages).toEqual([0]);
    expect(scripts.examples).toEqual([
      "Form fields lose 4 scripts that format, examine or calculate values",
      "Document script \u{201c}init\u{201d}: var NAMEDSECRET = 1;",
      "When the document opens: script: app.alert('OPENSECRET');",
      "The document, before close: script: console.println('CLOSESECRET');",
      "1 more script or action in other parts of the file",
    ]);
    expect(of(found, "links")!.count).toBe(6);
    expect(of(found, "bookmarks")!.count).toBe(2);
    expect(of(found, "formFields")!.count).toBe(1);
  });

  it("removes them and leaves what is harmless", () => {
    const bytes = scriptsDoc();
    for (const word of secrets) expect(has(bytes, word), word).toBe(true);
    const r = run(bytes, ["scripts"]);
    expect(r.removed).toEqual({ scripts: 15 });
    expect(of(r.after, "scripts")).toBeUndefined();
    expect(of(r.saved, "scripts")).toBeUndefined();
    for (const word of [...secrets, "/JavaScript", "/JS", "/Launch", "/SubmitForm", "/ImportData", "/GoToR", "/AA", "/CO"]) expect(has(r.out, word), word).toBe(false);
    // The web link stays; the links that only ran something are gone. The bookmarks and the field stay.
    expect(of(r.saved, "links")).toMatchObject({ count: 1, examples: ["example.com: 1 link"] });
    expect(of(r.saved, "bookmarks")!.count).toBe(2);
    expect(of(r.saved, "formFields")!.count).toBe(1);
    expect(has(r.out, "https://example.com/keep")).toBe(true);
    const reopened = open(r.out);
    // Going to the first page on opening was not a script.
    expect(reopened.getTrailer().get("Root", "OpenAction", "S").asName()).toBe("GoTo");
    expect(reopened.getTrailer().get("Root", "OpenAction", "Next").isNull()).toBe(true);
    reopened.destroy();
    samePictures(bytes, r.out);
    expect(r.text).toContain("Scripts page");
  });

  it("counts the same whatever else is removed with them", () => {
    const r = run(scriptsDoc(), everything());
    expect(r.removed).toMatchObject({ scripts: 15, links: 6, bookmarks: 2, formFields: 1 });
    expect(r.saved).toEqual([]);
    for (const word of secrets) expect(has(r.out, word), word).toBe(false);
  });
});

describe("thumbnails", () => {
  it("finds and removes the pictures of pages", () => {
    const bytes = thumbnailDoc();
    expect(countImages(bytes)).toBe(1);
    const r = run(bytes, ["thumbnails"]);
    expect(of(r.before, "thumbnails")).toEqual({ kind: "thumbnails", count: 1, pages: [0], examples: ["A thumbnail of page 1"] });
    expect(r.removed).toEqual({ thumbnails: 1 });
    expect(of(r.after, "thumbnails")).toBeUndefined();
    expect(of(r.saved, "thumbnails")).toBeUndefined();
    expect(has(r.out, "/Thumb")).toBe(false);
    expect(countImages(r.out)).toBe(0);
    samePictures(bytes, r.out);
  });
});

describe("leftovers", () => {
  const secrets = ["VERSIONSECRET", "PIECESECRET", "PAGEPIECESECRET", "SPIDERSECRET", "COLLECTIONSECRET"];

  it("finds earlier versions and private data", () => {
    const bytes = leftoversDoc();
    expect(Buffer.from(bytes).toString("latin1").match(/%%EOF/g)!.length).toBe(2);
    const doc = open(bytes);
    const found = of(inspect(doc), "leftovers")!;
    doc.destroy();
    // One earlier version, private data on the catalog and the page, a web capture and a portfolio.
    expect(found.count).toBe(5);
    expect(found.examples).toEqual([
      "1 earlier version of the file inside it",
      "Private data of programs on 2 objects (SomeProgram, OtherProgram)",
      "Data from a web capture",
      "Portfolio layout of the attachments",
      "The program cannot count unused objects here. A full save removes them.",
    ]);
  });

  it("removes the private data; the earlier version goes with the full rewrite, and only with it", () => {
    const bytes = leftoversDoc();
    for (const word of secrets) expect(has(bytes, word), word).toBe(true);
    // The page no longer shows the old words: they are only in the earlier version.
    expect(validatePdf(bytes).text.join("\n")).not.toContain("VERSIONSECRET");
    expect(REMOVAL_LEAVES_TRACES).toBe(true);

    const doc = open(bytes);
    expect(remove(doc, ["leftovers"])).toEqual({ leftovers: 4 });
    // Until it is saved in full the earlier version is still there, and inspect goes on saying so.
    const still = of(inspect(doc), "leftovers")!;
    expect(still.count).toBe(1);
    expect(still.examples[0]).toBe("1 earlier version of the file inside it");
    const appended = save(doc, "incremental");
    for (const word of secrets) expect(has(appended, word), word).toBe(true);
    const out = save(doc);
    doc.destroy();
    for (const word of [...secrets, "/PieceInfo", "/LastModified", "/SpiderInfo", "/Collection"]) expect(has(out, word), word).toBe(false);
    expect(Buffer.from(out).toString("latin1").match(/%%EOF/g)!.length).toBe(1);
    const { text } = validatePdf(out);
    expect(text.join("\n")).toContain("New words");
    const reopened = open(out);
    expect(of(inspect(reopened), "leftovers")).toBeUndefined();
    reopened.destroy();
    samePictures(bytes, out);
  });
});

describe("everything at once", () => {
  it("leaves nothing to find in any of the documents", () => {
    const made: [string, Uint8Array, string[]][] = [
      ["hidden text", hiddenTextDoc(), ["Stamped visible", "after two", "SHAREDWORDS"]],
      ["layers", layersDoc(), ["On layer words", "tail words"]],
      ["scripts", scriptsDoc(), ["Scripts page"]],
      ["metadata", metadataDoc(), ["Metadata page"]],
      ["leftovers", leftoversDoc(), ["New words"]],
      ["comments", commentsDoc().bytes, ["Commented page"]],
      ["thumbnail", thumbnailDoc(), ["Page without"]],
    ];
    for (const [name, bytes, words] of made) {
      const r = run(bytes, everything());
      expect(r.saved, name).toEqual([]);
      expect(r.notes, name).toEqual([]);
      for (const word of words) expect(r.text, name + ": " + word).toContain(word);
      for (const word of ["SECRET", "/Producer", "/Metadata", "/JS", "/OCProperties", "/Outlines", "/Annots", "/AcroForm", "/PieceInfo", "/Thumb", "/EmbeddedFile"]) {
        expect(has(r.out, word), name + ": " + word).toBe(false);
      }
    }
  });

  it("refuses a kind it does not know", () => {
    const doc = open(fixture("sample.pdf"));
    expect(() => remove(doc, ["metadata", "everything" as HiddenKind])).toThrow(/Unknown type of hidden data/);
    expect(doc.hasUnsavedChanges()).toBe(false);
    doc.destroy();
  });
});

describe("a long document", () => {
  const file = path.resolve(import.meta.dirname, "..", "bench", "corpus", "text-5000.pdf");
  it.skipIf(!fs.existsSync(file))("is inspected and sanitized in reasonable time", () => {
    const bytes = new Uint8Array(fs.readFileSync(file));
    const doc = open(bytes);
    const total = doc.countPages();
    let calls = 0;
    let last = 0;
    let t = performance.now();
    const found = inspect(doc, (done, of) => {
      expect(of).toBe(total);
      expect(done).toBe(last + 1);
      last = done;
      calls++;
    });
    const inspectMs = performance.now() - t;
    wellFormed(found);
    expect(calls).toBe(total);
    last = 0;
    t = performance.now();
    const removed = remove(doc, everything(), (done) => {
      expect(done).toBeGreaterThan(last);
      last = done;
    });
    const removeMs = performance.now() - t;
    expect(last).toBe(total);
    t = performance.now();
    const out = save(doc);
    const saveMs = performance.now() - t;
    doc.destroy();
    const reopened = open(out);
    expect(reopened.countPages()).toBe(total);
    expect(inspect(reopened)).toEqual([]);
    reopened.destroy();
    console.log(
      "text-5000.pdf (" + total + " pages): inspect " + Math.round(inspectMs) + " ms, remove everything " + Math.round(removeMs) + " ms, full save " + Math.round(saveMs) + " ms; found " +
        JSON.stringify(found.map((i) => [i.kind, i.count])) + "; removed " + JSON.stringify(removed),
    );
    expect(inspectMs).toBeLessThan(20_000);
    expect(removeMs).toBeLessThan(20_000);
  }, 120_000);

  it.skipIf(!fs.existsSync(file))("with something hidden on every page", () => {
    const doc = open(new Uint8Array(fs.readFileSync(file)));
    const total = doc.countPages();
    // Invisible text, a link and a thumbnail on each page; metadata and a script for the document.
    const thumb = doc.addImage(new mupdf.Image(new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, 4, 4], false)));
    for (let i = 0; i < total; i++) {
      const page = doc.findPage(i);
      const contents = page.get("Contents");
      const hidden = doc.addStream("q BT 3 Tr /F1 10 Tf 72 20 Td (HIDDENWORDS " + i + ") Tj ET Q", {});
      page.put("Contents", [...(contents.isArray() ? Array.from({ length: contents.length }, (_, k) => contents.get(k)) : [contents]), hidden]);
      page.put("Annots", [doc.addObject({ Type: doc.newName("Annot"), Subtype: doc.newName("Link"), Rect: [72, 72, 172, 90], A: { S: doc.newName("URI"), URI: doc.newString("https://example.com/" + i) } })]);
      page.put("Thumb", thumb);
    }
    doc.getTrailer().put("Info", doc.addObject({ Title: doc.newString("Long") }));
    doc.getTrailer().get("Root").put("OpenAction", { S: doc.newName("JavaScript"), JS: doc.newString("app.alert(1)") });
    const bytes = save(doc, "compress=yes");
    doc.destroy();

    const again = open(bytes);
    let t = performance.now();
    const found = inspect(again);
    const inspectMs = performance.now() - t;
    wellFormed(found);
    expect(found.map((i) => [i.kind, i.count])).toEqual([["metadata", 1], ["hiddenText", total], ["scripts", 1], ["links", total], ["thumbnails", total]]);
    t = performance.now();
    const removed = remove(again, everything());
    const removeMs = performance.now() - t;
    expect(removed).toMatchObject({ metadata: 1, hiddenText: total, scripts: 1, links: total, thumbnails: total });
    t = performance.now();
    const out = save(again);
    const saveMs = performance.now() - t;
    again.destroy();
    const reopened = open(out);
    expect(inspect(reopened)).toEqual([]);
    reopened.destroy();
    expect(has(out, "HIDDENWORDS")).toBe(false);
    expect(has(bytes, "HIDDENWORDS 4999")).toBe(true);
    for (const index of [0, 2500, 4999]) expect(differing(picture(bytes, index), picture(out, index))).toBe(0);
    console.log("text-5000.pdf with hidden text, a link and a thumbnail on every page: inspect " + Math.round(inspectMs) + " ms, remove everything " + Math.round(removeMs) + " ms, full save " + Math.round(saveMs) + " ms");
    expect(inspectMs).toBeLessThan(20_000);
    expect(removeMs).toBeLessThan(30_000);
  }, 180_000);

  for (const name of ["form-200.pdf", "vector-sheet.pdf", "scan-60mb.pdf"]) {
    const other = path.resolve(import.meta.dirname, "..", "bench", "corpus", name);
    it.skipIf(!fs.existsSync(other))(name + " is sanitized without changing how it looks", () => {
      const bytes = new Uint8Array(fs.readFileSync(other));
      const doc = open(bytes);
      const total = doc.countPages();
      let t = performance.now();
      const found = inspect(doc);
      const inspectMs = performance.now() - t;
      wellFormed(found);
      t = performance.now();
      const result = removeWithNotes(doc, everything());
      const removeMs = performance.now() - t;
      const out = save(doc);
      doc.destroy();
      const reopened = open(out);
      expect(reopened.countPages()).toBe(total);
      const left = inspect(reopened);
      reopened.destroy();
      console.log(
        name + " (" + total + " pages): inspect " + Math.round(inspectMs) + " ms, remove everything " + Math.round(removeMs) + " ms; found " +
          JSON.stringify(found.map((i) => [i.kind, i.count])) + "; notes " + JSON.stringify(result.notes) + "; left " + JSON.stringify(left.map((i) => [i.kind, i.count])),
      );
      expect(left).toEqual([]);
      for (const index of [...new Set([0, Math.floor(total / 2), total - 1])]) expect(differing(picture(bytes, index), picture(out, index)), "page " + (index + 1)).toBe(0);
    }, 180_000);
  }
});
