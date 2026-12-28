/// The report of a comparison: a new PDF with a summary, then the pages that
/// differ, the older one before the newer, with the differences marked by
/// comments that any PDF reader shows.
import type * as MuPDF from "mupdf";
import { byPage, CATEGORIES, categoryOf, countChanges, MARK_COLORS } from "./compare-summary";
import type { CompareChange, CompareResult } from "./compare-types";
import type { Quad, Rgb } from "./types";

type Mupdf = typeof MuPDF;

export interface ReportSource {
  old: MuPDF.PDFDocument;
  new: MuPDF.PDFDocument;
  names: { old: string; new: string };
  result: CompareResult;
}

const [WIDTH, HEIGHT, MARGIN] = [612, 792, 54];

/** The text as the report's fonts can write it (Windows Western); what they cannot becomes "?". */
function encode(text: string): string {
  const others: Record<string, number> = { "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "–": 0x96, "—": 0x97, "…": 0x85, "•": 0x95, "€": 0x80 };
  let out = "";
  for (const c of text) {
    const code = others[c] ?? c.codePointAt(0)!;
    const byte = code < 32 || (code > 126 && code < 160 && !(c in others)) || code > 255 ? 63 : code;
    out += byte === 40 || byte === 41 || byte === 92 ? `\\${String.fromCharCode(byte)}` : byte > 126 ? `\\${byte.toString(8).padStart(3, "0")}` : String.fromCharCode(byte);
  }
  return out;
}

interface Row {
  text: string;
  size?: number;
  bold?: boolean;
  /** A square of this colour before the text. */
  swatch?: Rgb;
  gap?: number;
}

/** Add pages of plain rows of text to `out`. */
function writeRows(mupdf: Mupdf, out: MuPDF.PDFDocument, rows: Row[]) {
  const fonts = out.newDictionary();
  for (const [key, name] of [["F1", "Helvetica"], ["F2", "Helvetica-Bold"]]) {
    const font = new mupdf.Font(name);
    fonts.put(key, out.addSimpleFont(font));
    font.destroy();
  }
  const resources = out.newDictionary();
  resources.put("Font", fonts);
  let content = "";
  let y = HEIGHT - MARGIN;
  const finish = () => {
    if (content) out.insertPage(-1, out.addPage([0, 0, WIDTH, HEIGHT], 0, resources, content));
    content = "";
    y = HEIGHT - MARGIN;
  };
  for (const { text, size = 11, bold, swatch, gap = 0 } of rows) {
    // Broken into lines by the average width of a letter, which is near enough for plain rows.
    const most = Math.floor((WIDTH - 2 * MARGIN) / (size * 0.5));
    const lines = [""];
    for (const word of text.split(" ")) {
      const line = lines[lines.length - 1];
      if (line && line.length + word.length >= most) lines.push(word);
      else lines[lines.length - 1] = line ? `${line} ${word}` : word;
    }
    if (y - gap - size < MARGIN) finish();
    y -= gap;
    lines.forEach((line, i) => {
      if (y - size < MARGIN) finish();
      y -= size * 1.45;
      if (swatch && !i) content += `${swatch.join(" ")} rg ${MARGIN} ${y - 1} 10 10 re f\n`;
      const shown = line.length > most ? `${line.slice(0, most - 1)}…` : line;
      content += `BT 0 g /${bold ? "F2" : "F1"} ${size} Tf ${MARGIN + (swatch ? 18 : 0)} ${y} Td (${encode(shown)}) Tj ET\n`;
    });
  }
  finish();
}

const rectQuadBounds = (q: Quad): [number, number, number, number] => [
  Math.min(q[0], q[2], q[4], q[6]),
  Math.min(q[1], q[3], q[5], q[7]),
  Math.max(q[0], q[2], q[4], q[6]),
  Math.max(q[1], q[3], q[5], q[7]),
];

const WORDS = { old: "deleted or changed", new: "added or changed" };

/** Mark the differences on a page copied into the report, with a line at its head saying which it is. */
function mark(out: MuPDF.PDFDocument, at: number, side: "old" | "new", heading: string, changes: CompareChange[]) {
  const page = out.loadPage(at);
  const add = (type: MuPDF.PDFAnnotationType, color: Rgb | null, contents: string, set: (a: MuPDF.PDFAnnotation) => void) => {
    const annot = page.createAnnotation(type);
    set(annot);
    if (color) annot.setColor(color);
    annot.setContents(contents);
    annot.getObject().put("T", out.newString("Compare"));
    annot.update();
    annot.destroy();
  };
  const [left, top, right, bottom] = page.getBounds();
  for (const change of changes) {
    const category = categoryOf(change);
    const color = MARK_COLORS[category];
    const label = CATEGORIES.find((c) => c.id === category)!.label;
    const text = side === "old" ? change.oldText : change.newText;
    const contents = `${label} (${change.kind})${text ? `: ${text}` : ""}`;
    const quads = side === "old" ? change.oldQuads : change.newQuads;
    if (change.what === "page" && (change.kind === "inserted" || change.kind === "deleted")) {
      add("Square", change.kind === "inserted" ? MARK_COLORS.inserted : MARK_COLORS.deleted, contents, (a) => {
        a.setRect([left + 3, top + 3, right - 3, bottom - 3]);
        a.setBorderWidth(3);
      });
    } else if (change.what === "text" && quads.length) {
      add(side === "old" && (change.kind === "deleted" || change.kind === "replaced") ? "StrikeOut" : "Highlight", color, contents, (a) => a.setQuadPoints(quads));
    } else {
      for (const quad of quads) {
        add("Square", color, contents, (a) => {
          a.setRect(rectQuadBounds(quad));
          a.setBorderWidth(1.5);
        });
      }
    }
  }
  add("FreeText", null, heading, (a) => {
    a.setRect([left + 6, top + 2, Math.max(left + 40, Math.min(right - 6, left + 330)), top + 15]);
    a.setDefaultAppearance("Helv", 8, [0.35, 0.1, 0.1]);
  });
  page.destroy();
}

export function writeReport(mupdf: Mupdf, { old, new: newer, names, result }: ReportSource): MuPDF.PDFDocument {
  const out = new mupdf.PDFDocument();
  const { changes } = result;
  const touching = (side: "old" | "new", page: number) => changes.filter((c) => (side === "old" ? c.oldPage : c.newPage) === page);
  // The report's copies of the pages: those that differ, in the order of the documents.
  const copies: { side: "old" | "new"; page: number; changes: CompareChange[] }[] = [];
  for (const pair of result.pairs.slice(0, result.compared)) {
    const onOld = pair.old === null ? [] : touching("old", pair.old);
    const onNew = pair.new === null ? [] : touching("new", pair.new);
    const marked = (list: CompareChange[], side: "old" | "new") => list.some((c) => (side === "old" ? c.oldQuads : c.newQuads).length || c.what === "page");
    // Where one side has nothing to show but the other does, both go in, to be read together.
    if (!marked(onOld, "old") && !marked(onNew, "new") && !onOld.length && !onNew.length) continue;
    if (pair.old !== null) copies.push({ side: "old", page: pair.old, changes: onOld });
    if (pair.new !== null) copies.push({ side: "new", page: pair.new, changes: onNew });
  }

  const counts = countChanges(changes);
  const rows: Row[] = [
    { text: "Comparison report", size: 18, bold: true },
    { text: `Old: ${names.old} (${old.countPages()} pages)`, gap: 10 },
    { text: `New: ${names.new} (${newer.countPages()} pages)` },
    { text: result.options.content === "all" ? "Compared content: text, images, drawings, comments, form values and page sizes." : "Compared content: text and full pages only." },
    ...(result.complete ? [] : [{ text: `The comparison stopped before the end. It compared ${result.compared} of ${result.pairs.length} pages.`, bold: true }]),
    { text: changes.length ? `${changes.length} ${changes.length === 1 ? "difference" : "differences"}` : "The program found no differences.", size: 13, bold: true, gap: 14 },
    ...CATEGORIES.filter((c) => counts[c.id]).map((c) => ({ text: `${c.label}: ${counts[c.id]}`, swatch: MARK_COLORS[c.id] })),
    ...(changes.length
      ? [
          { text: "Marks", size: 13, bold: true, gap: 14 },
          { text: `On an old page, a strikethrough or a box marks ${WORDS.old} content. On a new page, a highlight or a box marks ${WORDS.new} content.` },
          { text: "The color of a mark shows its category in the list above. A frame around a full page shows an added or deleted page." },
          { text: "By page", size: 13, bold: true, gap: 14 },
          ...byPage(changes).map((g) => ({ text: `${g.place}: ${g.changes.length} ${g.changes.length === 1 ? "difference" : "differences"}` })),
        ]
      : []),
  ];
  writeRows(mupdf, out, rows);

  const first = out.countPages();
  const maps = { old: out.newGraftMap(), new: out.newGraftMap() };
  copies.forEach(({ side, page, changes: onPage }, n) => {
    maps[side].graftPage(-1, side === "old" ? old : newer, page);
    mark(out, first + n, side, `${side === "old" ? "Old" : "New"} document, page ${page + 1}`, onPage);
  });
  maps.old.destroy();
  maps.new.destroy();
  return out;
}
