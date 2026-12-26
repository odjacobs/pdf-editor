import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { familyOf } from "../src/engine/layout";
import type { Block, Paragraph, Table } from "../src/engine/types";
import { makePdf, mupdf, t, rule } from "./helpers";

function layoutOf(content: string, extra?: Parameters<typeof makePdf>[1]) {
  const engine = createEngine(mupdf);
  engine.open(makePdf([content], extra));
  return engine.pageLayout(0);
}
const say = (p: Paragraph) => p.runs.map((r) => r.text).join("");
const paragraphs = (blocks: Block[]) => blocks.filter((b): b is Paragraph => b.kind === "paragraph");
const tables = (blocks: Block[]) => blocks.filter((b): b is Table => b.kind === "table");
const cellText = (table: Table, row: number, column: number) => table.cells.find((c) => c.row === row && c.column === column)?.paragraphs.map(say).join("\n");

describe("font families", () => {
  it("names a font as a word processor does", () => {
    expect(familyOf("ABCDEF+TimesNewRomanPS-BoldItalicMT")).toBe("Times New Roman");
    expect(familyOf("Helvetica-Bold")).toBe("Arial");
    expect(familyOf("ArialMT")).toBe("Arial");
    expect(familyOf("Courier")).toBe("Courier New");
    expect(familyOf("XYZABC+Calibri,Bold")).toBe("Calibri");
    expect(familyOf("SourceSansPro-Semibold")).toBe("Source Sans Pro");
    expect(familyOf("Georgia")).toBe("Georgia");
  });
});

describe("paragraphs", () => {
  const page =
    t("F2", 22, 72, 90, "Annual Report") +
    // A paragraph of full lines, a word broken across two of them, ending short.
    t("F4", 10, 72, 130, "The warehouse received four hundred and twelve pallets in the first quar-") +
    t("F4", 10, 72, 142, "ter, of which all but nine were counted on the day they came in. The nine") +
    t("F4", 10, 72, 154, "were counted the next morning.") +
    // The next begins where the last line stopped short.
    t("F4", 10, 72, 166, "Losses were lower than in any year since records began, and the board has") +
    t("F4", 10, 72, 178, "asked that the method be written down.") +
    t("F2", 10, 72, 210, "What changed") +
    t("F1", 10, 72, 232, "1. Pallets are counted at the door.") +
    t("F1", 10, 72, 246, "2. Nothing is shelved before it is counted, whatever the hour and whoever") +
    t("F1", 10, 86, 258, "is asking.") +
    t("F1", 10, 72, 272, "\\225 Counts are checked weekly.") +
    t("F3", 10, 250, 320, "Centered words in italics", "1 0 0 rg") +
    t("F1", 8, 72, 40, "Acme Storage") +
    t("F1", 8, 300, 760, "Page 3");

  it("joins lines into paragraphs and mends words broken at a line's end", () => {
    const layout = layoutOf(page);
    const texts = paragraphs(layout.blocks).map(say);
    expect(texts[0]).toBe("Annual Report");
    expect(texts[1]).toBe(
      "The warehouse received four hundred and twelve pallets in the first quarter, of which all but nine were counted on the day they came in. The nine were counted the next morning.",
    );
    expect(texts[2]).toBe("Losses were lower than in any year since records began, and the board has asked that the method be written down.");
    expect(texts[3]).toBe("What changed");
  });

  it("tells headings, list items and their markers", () => {
    const blocks = paragraphs(layoutOf(page).blocks);
    expect(blocks[0].heading).toBe(1);
    expect(blocks[1].heading).toBeUndefined();
    expect(blocks[3].heading).toBe(3);
    const items = blocks.filter((b) => b.marker);
    expect(items.map((b) => [b.marker, say(b)])).toEqual([
      ["1.", "Pallets are counted at the door."],
      ["2.", "Nothing is shelved before it is counted, whatever the hour and whoever is asking."],
      ["•", "Counts are checked weekly."],
    ]);
    // The text of an item is set in from its number, which hangs to its left.
    expect(items[1].indent).toBeGreaterThan(10);
    expect(items[1].firstLine).toBeLessThan(0);
  });

  it("keeps how the text is set", () => {
    const blocks = paragraphs(layoutOf(page).blocks);
    expect(blocks[0].runs[0]).toMatchObject({ font: "Arial", size: 22, bold: true, italic: false, color: 0 });
    expect(blocks[1].runs).toHaveLength(1);
    expect(blocks[1].runs[0]).toMatchObject({ font: "Courier New", size: 10, bold: false });
    expect(blocks[1].leading).toBeCloseTo(1.2, 1);
    const centered = blocks.find((b) => say(b).startsWith("Centered"))!;
    expect(centered.runs[0]).toMatchObject({ font: "Times New Roman", italic: true, color: 0xff0000 });
    expect(centered.before).toBeGreaterThan(30);
  });

  it("keeps running heads and page numbers apart from the text", () => {
    const layout = layoutOf(page);
    expect(layout.header.map(say)).toEqual(["Acme Storage"]);
    expect(layout.footer.map(say)).toEqual(["Page 3"]);
    expect(paragraphs(layout.blocks).map(say)).not.toContain("Page 3");
    expect(layout.margins.left).toBeCloseTo(72, 0);
    expect(layout.margins.top).toBeGreaterThan(60);
  });

  it("says where links on text lead", () => {
    const layout = layoutOf(t("F1", 11, 72, 100, "See the site or chapter two for more."), (doc, page) => {
      const link = (rect: number[], action: (d: typeof doc) => InstanceType<typeof mupdf.PDFObject>) => {
        const annot = doc.newDictionary();
        annot.put("Type", doc.newName("Annot"));
        annot.put("Subtype", doc.newName("Link"));
        const box = doc.newArray();
        for (const v of rect) box.push(v);
        annot.put("Rect", box);
        annot.put("A", action(doc));
        return doc.addObject(annot);
      };
      const annots = doc.newArray();
      annots.push(
        link([90, 688, 130, 704], (d) => {
          const a = d.newDictionary();
          a.put("S", d.newName("URI"));
          a.put("URI", d.newString("https://example.com/"));
          return a;
        }),
      );
      page.put("Annots", annots);
    });
    const runs = paragraphs(layout.blocks)[0].runs;
    const linked = runs.filter((r) => r.link);
    expect(linked.map((r) => r.link)).toEqual(["https://example.com/"]);
    expect(linked[0].text).toContain("site");
    expect(runs.map((r) => r.text).join("")).toBe("See the site or chapter two for more.");
  });
});

describe("reading order", () => {
  it("reads down one column and then the next, under a heading that spans both", () => {
    const line = (n: number, side: string) => `${side} column line ${n} runs right across its column.`;
    let content = t("F2", 18, 72, 80, "Two columns under one heading");
    for (let n = 0; n < 6; n++) {
      // A break between paragraphs at the same height in both columns must not send the reader across.
      const top = 120 + n * 12 + (n >= 3 ? 10 : 0);
      content += t("F4", 9, 72, top, line(n + 1, "Left")) + t("F4", 9, 340, top, line(n + 1, "Right"));
    }
    const layout = layoutOf(content);
    expect(tables(layout.blocks)).toHaveLength(0);
    const text = paragraphs(layout.blocks).map(say).join(" | ");
    expect(text.indexOf("Two columns")).toBe(0);
    expect(text.indexOf("Left column line 6")).toBeGreaterThan(0);
    expect(text.indexOf("Left column line 6")).toBeLessThan(text.indexOf("Right column line 1"));
    expect(text.indexOf("Right column line 1")).toBeLessThan(text.indexOf("Right column line 6"));
  });
});

describe("tables", () => {
  it("reads a table drawn with lines, with cells that span and are shaded", () => {
    const xs = [72, 222, 322, 422];
    const ys = [200, 220, 240, 260, 280];
    let content = t("F1", 11, 72, 180, "Stock at the end of March");
    // A shaded heading row, drawn before its text.
    content += `0.8 0.9 1 rg ${xs[0]} ${792 - ys[1]} ${xs[3] - xs[0]} ${ys[1] - ys[0]} re f 0 g\n`;
    for (const y of ys) content += rule(xs[0], y, xs[3], y);
    // The last row has one cell across the first two columns: no line between them there.
    for (const [i, x] of xs.entries()) content += rule(x, ys[0], x, i === 1 ? ys[3] : ys[4]);
    const cell = (row: number, column: number, text: string, font: "F1" | "F2" = "F1") => t(font, 10, xs[column] + 4, ys[row] + 14, text);
    content += cell(0, 0, "Item", "F2") + cell(0, 1, "Count", "F2") + cell(0, 2, "Value", "F2");
    content += cell(1, 0, "Pallet jacks") + cell(1, 1, "12") + cell(1, 2, "4,800.00");
    content += cell(2, 0, "Shelving bays") + cell(2, 1, "140") + cell(2, 2, "21,000.00");
    content += cell(3, 0, "Total") + cell(3, 2, "25,800.00");
    content += t("F1", 11, 72, 310, "Counted by hand.");
    const layout = layoutOf(content);
    const [table] = tables(layout.blocks);
    expect(table.ruled).toBe(true);
    expect(table.columns.map(Math.round)).toEqual([150, 100, 100]);
    expect(table.rows.map(Math.round)).toEqual([20, 20, 20, 20]);
    expect(cellText(table, 0, 0)).toBe("Item");
    expect(cellText(table, 2, 1)).toBe("140");
    expect(cellText(table, 2, 2)).toBe("21,000.00");
    const total = table.cells.find((c) => c.row === 3 && c.column === 0)!;
    expect([total.columnSpan, total.rowSpan]).toEqual([2, 1]);
    expect(table.cells.find((c) => c.row === 3 && c.column === 1)).toBeUndefined();
    const fill = table.cells.find((c) => c.row === 0 && c.column === 1)!.fill!;
    expect([fill >> 16, (fill >> 8) & 255, fill & 255].map((v) => Math.round(v / 5) * 5)).toEqual([205, 230, 255]);
    expect(table.cells.find((c) => c.row === 1 && c.column === 1)!.fill).toBeUndefined();
    expect(table.cells.find((c) => c.row === 0 && c.column === 0)!.paragraphs[0].runs[0].bold).toBe(true);
    // The table stands between the text above it and the text below.
    expect(layout.blocks.map((b) => (b.kind === "paragraph" ? say(b) : b.kind))).toEqual(["Stock at the end of March", "table", "Counted by hand."]);
  });

  it("reads a table set in columns without lines", () => {
    const rows = [
      ["Region", "Orders", "Returned"],
      ["North", "1,204", "31"],
      ["South and the islands", "986", "12"],
      ["West", "77", "0"],
    ];
    let content = t("F1", 11, 72, 100, "Orders by region, all of last year.");
    rows.forEach((row, r) => row.forEach((text, c) => (content += t("F1", 10, [72, 260, 360][c], 140 + r * 16, text))));
    const layout = layoutOf(content);
    const [table] = tables(layout.blocks);
    expect(table.ruled).toBe(false);
    expect([table.rows.length, table.columns.length]).toEqual([4, 3]);
    expect(rows.map((_, r) => [0, 1, 2].map((c) => cellText(table, r, c)))).toEqual(rows);
    expect(paragraphs(layout.blocks).map(say)).toEqual(["Orders by region, all of last year."]);
  });
});

describe("pictures", () => {
  it("places a picture among the text it stands in", () => {
    const engine = createEngine(mupdf);
    engine.open(makePdf([t("F1", 11, 72, 100, "Above the picture.") + t("F1", 11, 72, 420, "Below the picture.")]));
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 20], false);
    pixmap.clear(128);
    engine.addAnnotation(0, { type: "Stamp", rect: [100, 150, 300, 250], image: pixmap.asPNG().slice() });
    // A stamp is a comment, not part of the page: only what is drawn on the page counts.
    expect(engine.pageLayout(0).blocks.map((b) => b.kind)).toEqual(["paragraph", "paragraph"]);
    const made = createEngine(mupdf);
    made.open(made.pdfFromImages([{ bytes: pixmap.asPNG().slice() }], { page: { width: 612, height: 792 }, margin: 100 }));
    const [picture] = made.pageLayout(0).blocks;
    expect(picture.kind).toBe("picture");
    expect(picture.box.map(Math.round)).toEqual([100, 293, 512, 499]);
  });
});
