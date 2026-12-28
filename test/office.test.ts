import path from "node:path";
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { decimalMark, readValue } from "../src/engine/office-excel";
import { readMarker } from "../src/engine/office-word";
import { makePdf, mupdf, officeParts, rule, t, unzip } from "./helpers";

const golden = (name: string) => path.join(import.meta.dirname, "golden", name);

/** Two pages with a little of everything: headings, paragraphs, lists, a ruled table, a table set in columns, a picture, a link. */
function report(): Uint8Array {
  const xs = [72, 222, 322, 422];
  const ys = [330, 350, 370, 390, 410];
  let one =
    t("F1", 8, 72, 40, "Acme Storage") +
    t("F1", 8, 300, 760, "Page 1") +
    t("F2", 22, 72, 90, "Annual Report") +
    t("F4", 10, 72, 130, "The warehouse received four hundred and twelve pallets in the first quar-") +
    t("F4", 10, 72, 142, "ter, of which all but nine were counted on the day they came in. The nine") +
    t("F4", 10, 72, 154, "were counted the next morning.") +
    t("F2", 10, 72, 190, "What changed") +
    t("F1", 10, 72, 212, "1. Pallets are counted at the door.") +
    t("F1", 10, 72, 226, "2. Nothing is shelved before it is counted, whatever the hour and whoever") +
    t("F1", 10, 86, 238, "is asking.") +
    t("F1", 10, 72, 252, "\\225 Counts are checked weekly & <signed>.") +
    t("F3", 10, 250, 290, "Centered words in italics", "1 0 0 rg") +
    t("F1", 11, 72, 316, "Stock at the end of March");
  one += `0.8 0.9 1 rg ${xs[0]} ${792 - ys[1]} ${xs[3] - xs[0]} ${ys[1] - ys[0]} re f 0 g\n`;
  for (const y of ys) one += rule(xs[0], y, xs[3], y);
  for (const [i, x] of xs.entries()) one += rule(x, ys[0], x, i === 1 ? ys[3] : ys[4]);
  const cell = (row: number, column: number, text: string, font: "F1" | "F2" = "F1") => t(font, 10, xs[column] + 4, ys[row] + 14, text);
  one += cell(0, 0, "Item", "F2") + cell(0, 1, "Count", "F2") + cell(0, 2, "Value", "F2");
  one += cell(1, 0, "Pallet jacks") + cell(1, 1, "12") + cell(1, 2, "4,800.00");
  one += cell(2, 0, "Shelving bays") + cell(2, 1, "140") + cell(2, 2, "21,000.00");
  one += cell(3, 0, "Total") + cell(3, 2, "25,800.00");
  // The page is full to its foot, and its last sentence runs on to the next page.
  one += t("F4", 10, 72, 700, "Every count is written in the book, and the book is kept by the door so that");
  const rows = [
    ["Region", "Orders", "Returned", "Share"],
    ["North", "1,204", "31", "53.1%"],
    ["South and the islands", "986", "12", "43.5%"],
    ["West", "77", "(4)", "3.4%"],
  ];
  let two = t("F1", 8, 72, 40, "Acme Storage") + t("F1", 8, 300, 760, "Page 2") + t("F4", 10, 72, 84, "anyone may read it.") + t("F2", 16, 72, 120, "Orders") + t("F1", 11, 72, 150, "See the site for orders by region.");
  rows.forEach((row, r) => row.forEach((text, c) => (two += t("F1", 10, [72, 260, 360, 450][c], 190 + r * 16, text))));
  const pdf = makePdf([one, two], (doc, page, n) => {
    if (n !== 1) return;
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 60, 40], false);
    pixmap.clear(96);
    const pictures = doc.newDictionary();
    pictures.put("Im0", doc.addImage(new mupdf.Image(pixmap)));
    page.get("Resources").put("XObject", pictures);
    const both = doc.newArray();
    both.push(page.get("Contents"));
    both.push(doc.addStream("q 180 0 0 120 216 300 cm /Im0 Do Q\n", doc.newDictionary()));
    page.put("Contents", both);
    const link = doc.newDictionary();
    link.put("Type", doc.newName("Annot"));
    link.put("Subtype", doc.newName("Link"));
    const box = doc.newArray();
    for (const v of [90, 638, 130, 654]) box.push(v);
    link.put("Rect", box);
    const action = doc.newDictionary();
    action.put("S", doc.newName("URI"));
    action.put("URI", doc.newString("https://example.com/a?b=1&c=2"));
    link.put("A", action);
    const annots = doc.newArray();
    annots.push(doc.addObject(link));
    // Links that are not web or mail addresses: these must not reach an exported file.
    for (const [at, address] of [[600, "javascript:alert(1)"], [560, "file:///etc/passwd"], [520, "https://example.com/\u0001x"]] as const) {
      const bad = doc.newDictionary();
      bad.put("Type", doc.newName("Annot"));
      bad.put("Subtype", doc.newName("Link"));
      const area = doc.newArray();
      for (const v of [72, at, 400, at + 16]) area.push(v);
      bad.put("Rect", area);
      const run = doc.newDictionary();
      run.put("S", doc.newName("URI"));
      run.put("URI", doc.newString(address));
      bad.put("A", run);
      annots.push(doc.addObject(bad));
    }
    page.put("Annots", annots);
  });
  return pdf;
}

function opened() {
  const engine = createEngine(mupdf);
  engine.open(report());
  return engine;
}

/** The text a part shows, tags taken out. */
const shown = (part: string) => part.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"');

describe("Word", () => {
  it("writes a document whose text runs on, with headings, lists, tables and pictures", async () => {
    const docx = opened().exportWord([0, 1], { layout: "flow", headers: true });
    const parts = officeParts(docx);
    expect([...unzip(docx).keys()]).toEqual([
      "[Content_Types].xml",
      "word/media/image1.png",
      "word/header1.xml",
      "word/footer1.xml",
      "word/document.xml",
      "word/styles.xml",
      "word/settings.xml",
      "word/numbering.xml",
      "word/_rels/document.xml.rels",
      "_rels/.rels",
    ]);
    const document = parts.get("word/document.xml")!;
    await expect(document).toMatchFileSnapshot(golden("office-flow.document.xml"));
    // A heading by style; the words mended across the line and across the page.
    expect(document).toMatch(/<w:pStyle w:val="Heading1"\/>.*?Annual Report/);
    // The heading styles add no weight of their own: a heading set light on the page would come out bold in Word.
    expect(parts.get("word/styles.xml")!).not.toContain("<w:b/>");
    expect(shown(document)).toContain("pallets in the first quarter, of which");
    expect(shown(document)).toContain("the book is kept by the door so that anyone may read it.");
    expect(shown(document)).toContain("Counts are checked weekly & <signed>.");
    // Lists are Word's own: the numbers and the bullet are not in the text.
    expect(document.match(/<w:numPr>/g)).toHaveLength(3);
    expect(shown(document)).not.toMatch(/1\. Pallets|• Counts/);
    const numbering = parts.get("word/numbering.xml")!;
    expect(numbering).toContain('<w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/>');
    expect(numbering).toContain('<w:numFmt w:val="bullet"/>');
    // The table: three columns, a cell across two of them, a shaded row.
    expect(document.match(/<w:tbl>/g)).toHaveLength(2);
    expect(document).toContain('<w:gridCol w:w="3000"/><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/>');
    expect(document).toContain('<w:gridSpan w:val="2"/>');
    expect(document).toMatch(/<w:shd w:val="clear" w:color="auto" w:fill="CCE[56]FF"\/>/);
    expect(document).toContain('<w:jc w:val="center"/>');
    expect(document).toContain('<w:color w:val="FF0000"/>');
    // The picture, and where the link leads.
    expect(document).toContain('<wp:extent cx="2286000" cy="1524000"/>');
    const rels = parts.get("word/_rels/document.xml.rels")!;
    expect(rels).toContain('Target="https://example.com/a?b=1&amp;c=2" TargetMode="External"');
    // Scripts, files and addresses with control characters are left behind.
    expect(rels.match(/TargetMode="External"/g)).toHaveLength(1);
    for (const part of parts.values()) if (typeof part === "string") expect(part).not.toMatch(/javascript:|file:\/\//);
    expect(rels).toContain('Target="media/image1.png"');
    // Running heads go to the header and footer, the page number as a field.
    expect(shown(document)).not.toContain("Acme Storage");
    expect(shown(parts.get("word/header1.xml")!).trim()).toBe("Acme Storage");
    expect(parts.get("word/footer1.xml")).toMatch(/Page <\/w:t>.*<w:instrText xml:space="preserve"> PAGE <\/w:instrText>/);
    expect(document).toContain('<w:pgSz w:w="12240" w:h="15840"/>');
  });

  it("is read back by another program with the same text in the same order", () => {
    const docx = opened().exportWord([0, 1], { layout: "flow" });
    const back = mupdf.Document.openDocument(docx, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    let text = "";
    for (let i = 0; i < back.countPages(); i++) text += back.loadPage(i).toStructuredText("").asText();
    const flat = text.replace(/\s+/g, " ");
    const order = ["Annual Report", "counted the next morning.", "What changed", "Pallets are counted at the door.", "Stock at the end of March", "Shelving bays", "21,000.00", "anyone may read it.", "Orders", "South and the islands", "43.5%"];
    const places = order.map((piece) => flat.indexOf(piece));
    expect(places.every((at) => at >= 0)).toBe(true);
    expect([...places].sort((a, b) => a - b)).toEqual(places);
    // Without headers asked for, running heads are left out altogether.
    expect(flat).not.toContain("Acme Storage");
  });

  it("writes each piece where it stood when the layout is to be exact", async () => {
    const parts = officeParts(opened().exportWord([0], { layout: "exact" }));
    const document = parts.get("word/document.xml")!;
    await expect(document).toMatchFileSnapshot(golden("office-exact.document.xml"));
    // The heading's frame is where the heading was: 72 points in, its top some 70 down.
    expect(document).toMatch(/<w:framePr w:w="\d+" w:hRule="auto" w:wrap="none" w:vAnchor="page" w:hAnchor="page" w:x="1440" w:y="1[34]\d\d"\/>/);
    expect(document).toContain('w:vertAnchor="page" w:horzAnchor="page" w:tblpX="1440" w:tblpY="6600"');
    // In frames the list markers are text again, and nothing is numbered by Word.
    expect(shown(document)).toContain("1. Pallets are counted at the door.");
    expect(parts.has("word/numbering.xml")).toBe(false);
  });

  it("leaves pictures out when asked", () => {
    const docx = opened().exportWord([1], { layout: "flow", noPictures: true });
    expect([...unzip(docx).keys()].some((name) => name.includes("media"))).toBe(false);
    expect(officeParts(docx).get("word/document.xml")).not.toContain("<w:drawing>");
  });

  it("tells what kind of list a marker belongs to", () => {
    expect(readMarker("3.")).toEqual({ kind: "decimal", form: "%1.", value: 3 });
    expect(readMarker("(b)")).toEqual({ kind: "lowerLetter", form: "(%1)", value: 2 });
    expect(readMarker("iv)")).toEqual({ kind: "lowerRoman", form: "%1)", value: 4 });
    expect(readMarker("i.")).toMatchObject({ kind: "lowerRoman", value: 1 });
    expect(readMarker("i.", readMarker("h."))).toMatchObject({ kind: "lowerLetter", value: 9 });
    expect(readMarker("C.")).toMatchObject({ kind: "upperLetter", value: 3 });
    expect(readMarker("•")).toMatchObject({ kind: "bullet" });
    expect(readMarker("–")).toMatchObject({ kind: "bullet" });
  });
});

describe("Excel", () => {
  it("reads numbers as they are written", () => {
    expect(readValue("1,204", ".")).toEqual({ number: 1204, format: "#,##0" });
    expect(readValue("4,800.00", ".")).toEqual({ number: 4800, format: "#,##0.00" });
    expect(readValue("12", ".")).toEqual({ number: 12, format: "General" });
    expect(readValue("-3.5", ".")).toEqual({ number: -3.5, format: "0.0" });
    expect(readValue("(1,250)", ".")).toEqual({ number: -1250, format: "#,##0" });
    expect(readValue("53.1%", ".")).toEqual({ number: 0.531, format: "0.0%" });
    expect(readValue("$1,234.50", ".")).toEqual({ number: 1234.5, format: "$#,##0.00" });
    expect(readValue("1.234,50 €", ",")).toEqual({ number: 1234.5, format: '#,##0.00"€"' });
    expect(readValue("2026-03-31", ".")).toEqual({ number: 46112, format: "yyyy-mm-dd" });
    // Not numbers: a date, a part number, a code that starts with a zero, a version, a phone number, words.
    for (const text of ["31/03/2026", "12-B", "00412", "1.2.3", "555 0101 22 33 44 55 66", "North", "2026-02-30", "1,20,400", ""]) expect(readValue(text, ".")).toEqual({ text });
  });

  it("tells which mark is the decimal one from the numbers themselves", () => {
    expect(decimalMark(["1,204", "4,800.00", "12"])).toBe(".");
    expect(decimalMark(["1.204", "4.800,00", "12"])).toBe(",");
    expect(decimalMark(["3,5", "12,25"])).toBe(",");
    expect(decimalMark(["North", "1,204"])).toBe(".");
  });

  it("writes a sheet for each table, with numbers as numbers", async () => {
    const xlsx = opened().exportExcel([0, 1], { sheets: "tables", typed: true });
    const parts = officeParts(xlsx);
    expect(parts.get("xl/workbook.xml")).toContain('<sheet name="Page 1" sheetId="1" r:id="rId1"/><sheet name="Page 2" sheetId="2" r:id="rId2"/>');
    const one = parts.get("xl/worksheets/sheet1.xml")!;
    await expect(one).toMatchFileSnapshot(golden("office-tables.sheet1.xml"));
    expect(one).toContain('<c r="A1" s="1" t="inlineStr"><is><t xml:space="preserve">Item</t></is></c>');
    expect(one).toMatch(/<c r="B3" s="\d+"><v>140<\/v><\/c><c r="C3" s="\d+"><v>21000<\/v><\/c>/);
    expect(one).toContain('<mergeCell ref="A4:B4"/>');
    const two = parts.get("xl/worksheets/sheet2.xml")!;
    expect(two).toMatch(/<c r="D2" s="\d+"><v>0\.531<\/v><\/c>/);
    expect(two).toMatch(/<c r="C4" s="\d+"><v>-4<\/v><\/c>/);
    expect(two).toContain("South and the islands");
    const styles = parts.get("xl/styles.xml")!;
    expect(styles).toContain("<font><b/>");
    expect(styles).toMatch(/<fgColor rgb="FFCCE[56]FF"\/>/);
    expect(styles).toContain('numFmtId="4"');
    expect(styles).toContain('<numFmt numFmtId="164" formatCode="0.0%"/>');
  });

  it("keeps everything as text unless asked to read numbers", () => {
    const parts = officeParts(opened().exportExcel([0], { sheets: "tables" }));
    expect(parts.get("xl/worksheets/sheet1.xml")).toContain('<is><t xml:space="preserve">21,000.00</t></is>');
    expect(parts.get("xl/worksheets/sheet1.xml")).not.toContain("<v>");
  });

  it("writes a sheet for each page with all its text when asked", () => {
    const parts = officeParts(opened().exportExcel([0, 1], { sheets: "pages", typed: true }));
    const one = shown(parts.get("xl/worksheets/sheet1.xml")!);
    expect(one.indexOf("Annual Report")).toBeLessThan(one.indexOf("What changed"));
    expect(one).toContain("2. Nothing is shelved before it is counted, whatever the hour and whoever is asking.");
    // The table follows the text above it, in rows of its own.
    expect(parts.get("xl/worksheets/sheet1.xml")).toMatch(/<row r="(\d+)"><c r="A\1"[^>]*><is><t xml:space="preserve">Stock at the end of March<\/t>.*<c r="B\d+" s="\d+"><v>140<\/v>/);
  });

  it("says so when there are no tables", () => {
    const engine = createEngine(mupdf);
    engine.open(makePdf([t("F1", 11, 72, 100, "Nothing but a sentence.")]));
    expect(() => engine.exportExcel([0], { sheets: "tables" })).toThrow(/no tables/);
  });
});

describe("PowerPoint", () => {
  it("writes a slide for each page, with text that can be edited", async () => {
    const pptx = opened().exportPowerPoint([0, 1], { slides: "editable" });
    const parts = officeParts(pptx);
    expect(parts.get("ppt/presentation.xml")).toContain('<p:sldSz cx="7772400" cy="10058400"/>');
    expect(parts.get("ppt/presentation.xml")!.match(/<p:sldId /g)).toHaveLength(2);
    const one = parts.get("ppt/slides/slide1.xml")!;
    await expect(one).toMatchFileSnapshot(golden("office-editable.slide1.xml"));
    // The heading where it stood, in its own type.
    expect(one).toMatch(/<a:off x="914400" y="8\d{5}"\/>.*?<a:rPr lang="en-US" sz="2200" b="1" dirty="0">.*?<a:t>Annual Report<\/a:t>/);
    expect(one).toContain("<a:tbl>");
    expect(one).toContain('<a:tc gridSpan="2">');
    expect(one).toContain('<a:tc hMerge="1">');
    expect(shown(one)).toContain("Acme Storage");
    const two = parts.get("ppt/slides/slide2.xml")!;
    expect(two).toContain("<p:pic>");
    expect(parts.get("ppt/slides/_rels/slide2.xml.rels")).toContain('Target="https://example.com/a?b=1&amp;c=2" TargetMode="External"');
    expect([...unzip(pptx).keys()]).toContain("ppt/media/image1.png");
  });

  it("writes slides that are pictures of the pages when asked", () => {
    const pptx = opened().exportPowerPoint([0, 1], { slides: "pictures", dpi: 50 });
    const files = unzip(pptx);
    const parts = officeParts(pptx);
    expect(parts.get("ppt/slides/slide1.xml")).not.toContain("<a:t>");
    expect(parts.get("ppt/slides/slide1.xml")).toContain('<a:off x="0" y="0"/><a:ext cx="7772400" cy="10058400"/>');
    const picture = new mupdf.Image(files.get("ppt/media/image1.png")!);
    expect([picture.getWidth(), picture.getHeight()]).toEqual([425, 550]);
    expect(files.has("ppt/media/image2.png")).toBe(true);
  });
});
