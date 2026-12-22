/// Writes public/dev/tier1.pdf: a small document with everything the viewing
/// features need to be tried on: bookmarks (nested, and one to a web
/// address), links (to a page and to a web address), an attached file, two
/// layers (one hidden to begin with) and text worth searching.
/// Run: node scripts/make-tier1-fixture.mjs
import fs from "node:fs";
import path from "node:path";
import * as mupdf from "mupdf";

const doc = new mupdf.PDFDocument();
const name = (n) => doc.newName(n);
const dict = (entries) => {
  const d = doc.newDictionary();
  for (const [key, value] of Object.entries(entries)) d.put(key, value);
  return d;
};
const array = (items) => {
  const a = doc.newArray();
  for (const item of items) a.push(typeof item === "number" ? doc.newReal(item) : item);
  return a;
};
const hex = (text) => "<" + [...text].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("") + ">";

const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
const notes = doc.addObject(dict({ Type: name("OCG"), Name: doc.newString("Notes") }));
const grid = doc.addObject(dict({ Type: name("OCG"), Name: doc.newString("Grid") }));

const PAGES = 6;
const chapters = ["Introduction", "Receiving", "Storage", "Picking", "Dispatch", "Index"];
for (let i = 0; i < PAGES; i++) {
  const lines = [
    `BT /F1 22 Tf 72 720 Td ${hex(`Chapter ${i + 1}: ${chapters[i]}`)} Tj ET`,
    `BT /F1 12 Tf 72 680 Td ${hex(`The warehouse handbook, page ${i + 1} of ${PAGES}.`)} Tj ET`,
    `BT /F1 12 Tf 72 660 Td ${hex("Every pallet is counted when it arrives and again when it leaves.")} Tj ET`,
    `BT /F1 12 Tf 72 640 Td ${hex(i === 3 ? "Picking uses the zebra crossing by the loading dock." : "Walk only on the marked paths.")} Tj ET`,
  ];
  if (i === 0) {
    lines.push(`BT /F1 12 Tf 0 0 1 rg 72 560 Td ${hex("Go to chapter 4")} Tj ET`);
    lines.push(`BT /F1 12 Tf 0 0 1 rg 72 530 Td ${hex("Visit example.com")} Tj ET`);
    lines.push(`/OC /L1 BDC BT /F1 14 Tf 1 0 0 rg 72 440 Td ${hex("NOTE LAYER TEXT")} Tj ET 1 0 0 rg 72 380 200 40 re f EMC`);
    lines.push(`/OC /L2 BDC 0 0.5 0 rg 320 380 200 40 re f EMC`);
  }
  const resources = doc.addObject(dict({ Font: dict({ F1: font }), Properties: dict({ L1: notes, L2: grid }) }));
  doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, resources, lines.join("\n")));
}

const root = doc.getTrailer().get("Root");
root.put("OCProperties", dict({ OCGs: array([notes, grid]), D: dict({ Order: array([notes, grid]), OFF: array([grid]) }) }));

// Links on the first page.
const first = doc.findPage(0);
const link = (rect, extra) => doc.addObject(dict({ Type: name("Annot"), Subtype: name("Link"), Rect: array(rect), Border: array([0, 0, 0]), ...extra }));
first.put(
  "Annots",
  array([
    link([70, 555, 170, 575], { Dest: array([doc.findPage(3), name("XYZ"), 72, 760, 0]) }),
    link([70, 525, 180, 545], { A: dict({ S: name("URI"), URI: doc.newString("https://example.com/") }) }),
  ]),
);

// Bookmarks: one per chapter, two nested under "Storage", and one to a web address.
const outlines = doc.addObject(dict({ Type: name("Outlines") }));
const item = (title, parent, target) => doc.addObject(dict({ Title: doc.newString(title), Parent: parent, ...target }));
const to = (page, y = 760) => ({ Dest: array([doc.findPage(page), name("XYZ"), 72, y, 0]) });
const chain = (parent, items) => {
  items.forEach((it, i) => {
    if (i > 0) it.put("Prev", items[i - 1]);
    if (i < items.length - 1) it.put("Next", items[i + 1]);
  });
  parent.put("First", items[0]);
  parent.put("Last", items[items.length - 1]);
  parent.put("Count", doc.newInteger(items.length));
};
const top = chapters.map((title, i) => item(title, outlines, to(i)));
top.push(item("Example website", outlines, { A: dict({ S: name("URI"), URI: doc.newString("https://example.com/") }) }));
chain(outlines, top);
chain(top[2], [item("Cold storage", top[2], to(2, 680)), item("Dry storage", top[2], to(2, 640))]);
root.put("Outlines", outlines);

// An attached file.
const when = new Date("2026-01-15T12:00:00Z");
const text = new TextEncoder().encode("pallet,count\nA1,40\nB7,12\n");
doc.insertEmbeddedFile("stock.csv", doc.addEmbeddedFile("stock.csv", "text/csv", text, when, when, false));
doc.setMetaData("info:Title", "Warehouse handbook");
doc.setMetaData("info:Author", "Test Author");

const out = path.join(import.meta.dirname, "..", "public", "dev", "tier1.pdf");
fs.writeFileSync(out, doc.saveToBuffer("compress=yes").asUint8Array());
console.log("wrote", out, fs.statSync(out).size, "bytes");
