/// Writing a Word document from what the pages hold.
import type { Block, PageLayout, Paragraph, Picture, StyledRun, Table, WordExport } from "./convert-types";
import { emu, hex, Package, REL_TYPE, relations, type Relation, xml, XML_HEAD } from "./office";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const NAMESPACES =
  `xmlns:w="${W}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';

/** Points in twentieths, which is how Word measures. */
const twips = (points: number) => Math.round(points * 20);
const text = (p: Paragraph) => p.runs.map((r) => r.text).join("");

// ---- Lists -----------------------------------------------------------------

type ListKind = "bullet" | "decimal" | "lowerLetter" | "upperLetter" | "lowerRoman" | "upperRoman";
interface Marker {
  kind: ListKind;
  /** How the number is written: "%1.", "%1)", "(%1)". */
  form: string;
  /** The item's number; 1 for a bullet. */
  value: number;
}

const ROMAN: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100 };
function roman(s: string): number {
  let total = 0;
  const lower = s.toLowerCase();
  for (let i = 0; i < lower.length; i++) {
    const [now, next] = [ROMAN[lower[i]], ROMAN[lower[i + 1]] ?? 0];
    total += now < next ? -now : now;
  }
  return total;
}

/** What kind of list an item's marker makes it part of. `after` is the item before it, when that is of the same list. */
export function readMarker(marker: string, after?: Marker): Marker {
  const inner = /^\(?([^.()]+)[.)]?\)?$/.exec(marker)?.[1] ?? marker;
  const form = marker.startsWith("(") ? "(%1)" : marker.endsWith(")") ? "%1)" : "%1.";
  if (/^\d+$/.test(inner)) return { kind: "decimal", form, value: Number(inner) };
  if (!/^[A-Za-z]+$/.test(inner)) return { kind: "bullet", form: "", value: 1 };
  const upper = inner === inner.toUpperCase();
  const asRoman = /^[ivxlc]+$/i.test(inner) ? roman(inner) : 0;
  const asLetter = inner.length === 1 ? inner.toLowerCase().charCodeAt(0) - 96 : 0;
  // "i" after "h" is a letter; "i" at the start of a list, or after another roman numeral, is a numeral.
  const letters = after && (after.kind === "lowerLetter" || after.kind === "upperLetter") && asLetter === after.value + 1;
  if (asRoman && !letters && (asLetter === 0 || asRoman === 1 || (after && (after.kind === "lowerRoman" || after.kind === "upperRoman")))) {
    return { kind: upper ? "upperRoman" : "lowerRoman", form, value: asRoman };
  }
  return { kind: upper ? "upperLetter" : "lowerLetter", form, value: Math.max(1, asLetter) };
}

// ---- The document ----------------------------------------------------------

interface Writer {
  pack: Package;
  relations: Relation[];
  /** The lists begun so far: each its kind, form and first number. */
  lists: { kind: ListKind; form: string; start: number }[];
  /** The list the last paragraph written was an item of, and that item. */
  open: { id: number; marker: Marker } | null;
  drawings: number;
  options: WordExport;
  /** The size of the document's ordinary text. */
  body: number;
  font: string;
}

function relate(writer: Writer, type: string, target: string, external = false): string {
  const known = writer.relations.find((r) => r.type === type && r.target === target);
  if (known) return known.id;
  const id = `rId${writer.relations.length + 1}`;
  writer.relations.push({ id, type, target, external });
  return id;
}

function runXml(writer: Writer, run: StyledRun, field?: "PAGE"): string {
  const props =
    `<w:rFonts w:ascii="${xml(run.font)}" w:hAnsi="${xml(run.font)}" w:eastAsia="${xml(run.font)}" w:cs="${xml(run.font)}"/>` +
    (run.bold ? "<w:b/>" : "") +
    (run.italic ? "<w:i/>" : "") +
    (run.link ? '<w:color w:val="0563C1"/>' : run.color ? `<w:color w:val="${hex(run.color)}"/>` : "") +
    `<w:sz w:val="${Math.round(run.size * 2)}"/><w:szCs w:val="${Math.round(run.size * 2)}"/>` +
    (run.link ? '<w:u w:val="single"/>' : "") +
    (run.shift ? `<w:vertAlign w:val="${run.shift === "super" ? "superscript" : "subscript"}"/>` : "");
  if (field) {
    const part = (inner: string) => `<w:r><w:rPr>${props}</w:rPr>${inner}</w:r>`;
    return part('<w:fldChar w:fldCharType="begin"/>') + part(`<w:instrText xml:space="preserve"> ${field} </w:instrText>`) + part('<w:fldChar w:fldCharType="separate"/>') + part(`<w:t>${xml(run.text)}</w:t>`) + part('<w:fldChar w:fldCharType="end"/>');
  }
  // A tab or a line break inside the text is an element of its own.
  const pieces = run.text.split(/(\t|\n)/).map((piece) => (piece === "\t" ? "<w:tab/>" : piece === "\n" ? "<w:br/>" : piece ? `<w:t xml:space="preserve">${xml(piece)}</w:t>` : ""));
  const made = `<w:r><w:rPr>${props}</w:rPr>${pieces.join("")}</w:r>`;
  if (!run.link) return made;
  if (run.link.startsWith("#")) return `<w:hyperlink w:anchor="page${xml(run.link.slice(1))}" w:history="1">${made}</w:hyperlink>`;
  return `<w:hyperlink r:id="${relate(writer, REL_TYPE.hyperlink, run.link, true)}" w:history="1">${made}</w:hyperlink>`;
}

interface Placing {
  /** For the exact layout: where on the page the paragraph stands. */
  frame?: { x: number; y: number; width: number };
  /** Inside a table cell or a frame, where lists and space above are not wanted. */
  plain?: boolean;
  /** Written before the runs: a bookmark, for one. */
  lead?: string;
  /** A digit run to write as the page number. */
  pageNumber?: boolean;
}

function paragraphXml(writer: Writer, p: Paragraph, placing: Placing = {}): string {
  let numbering = "";
  if (p.marker && !placing.plain && !placing.frame) {
    const marker = readMarker(p.marker, writer.open?.marker);
    const runsOn = writer.open && writer.open.marker.kind === marker.kind && writer.open.marker.form === marker.form && (marker.kind === "bullet" || marker.value === writer.open.marker.value + 1);
    if (!runsOn) {
      writer.lists.push({ kind: marker.kind, form: marker.form, start: marker.value });
      writer.open = { id: writer.lists.length, marker };
    } else {
      writer.open!.marker = marker;
    }
    numbering = `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${writer.open!.id}"/></w:numPr>`;
  } else if (!placing.plain) {
    writer.open = null;
  }
  const size = p.runs[0]?.size ?? writer.body;
  const frame = placing.frame
    ? `<w:framePr w:w="${twips(placing.frame.width)}" w:hRule="auto" w:wrap="none" w:vAnchor="page" w:hAnchor="page" w:x="${twips(placing.frame.x)}" w:y="${twips(placing.frame.y)}"/>`
    : "";
  const before = placing.frame || placing.plain ? 0 : Math.min(p.before, 72);
  // Word's line spacing is a multiple of the font's own line height, which is about 1.15 of its size.
  const line = p.leading ? ` w:line="${Math.round(Math.max(0.8, Math.min(3, p.leading / 1.15)) * 240)}" w:lineRule="auto"` : "";
  const spacing = `<w:spacing w:before="${twips(before)}" w:after="0"${line}/>`;
  const hanging = p.marker && !placing.frame;
  const indent = placing.frame
    ? ""
    : hanging
      ? `<w:ind w:left="${twips(p.indent)}" w:hanging="${twips(Math.max(size, -p.firstLine))}"/>`
      : p.indent > 0.5 || Math.abs(p.firstLine) > 0.5
        ? `<w:ind w:left="${twips(p.indent)}"${p.firstLine > 0.5 ? ` w:firstLine="${twips(p.firstLine)}"` : p.firstLine < -0.5 ? ` w:hanging="${twips(-p.firstLine)}"` : ""}/>`
        : "";
  const align = p.align === "left" ? "" : `<w:jc w:val="${p.align === "justify" ? "both" : p.align}"/>`;
  const style = p.heading && !placing.plain ? `<w:pStyle w:val="Heading${p.heading}"/>` : "";
  let runs = p.runs;
  // In a frame the marker is part of the text again.
  if (p.marker && (placing.frame || placing.plain) && runs.length) runs = [{ ...runs[0], text: `${p.marker} ${runs[0].text}` }, ...runs.slice(1)];
  const written = runs.map((run) => {
    if (placing.pageNumber && /^\D*\d+\D*$/.test(run.text)) {
      // The number alone is the field; what stands around it stays as text.
      const [, lead, digits, trail] = /^(\D*)(\d+)(\D*)$/.exec(run.text)!;
      return (lead ? runXml(writer, { ...run, text: lead }) : "") + runXml(writer, { ...run, text: digits }, "PAGE") + (trail ? runXml(writer, { ...run, text: trail }) : "");
    }
    return runXml(writer, run);
  });
  return `<w:p><w:pPr>${style}${frame}${numbering}${spacing}${indent}${align}</w:pPr>${placing.lead ?? ""}${written.join("")}</w:p>`;
}

function drawingXml(writer: Writer, picture: Picture, anchor?: { x: number; y: number }): string {
  const name = writer.pack.picture("word/media", picture.format, picture.bytes);
  const rel = relate(writer, REL_TYPE.image, `media/${name}`);
  const id = ++writer.drawings;
  const [cx, cy] = [emu(picture.box[2] - picture.box[0]), emu(picture.box[3] - picture.box[1])];
  const graphic =
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>' +
    `<pic:nvPicPr><pic:cNvPr id="${id}" name="Picture ${id}"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="${rel}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
    "</pic:pic></a:graphicData></a:graphic>";
  const properties = `<wp:docPr id="${id}" name="Picture ${id}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>`;
  if (!anchor) return `<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/>${properties}${graphic}</wp:inline></w:drawing>`;
  return (
    `<w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${id}" behindDoc="1" locked="0" layoutInCell="1" allowOverlap="1">` +
    `<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${emu(anchor.x)}</wp:posOffset></wp:positionH>` +
    `<wp:positionV relativeFrom="page"><wp:posOffset>${emu(anchor.y)}</wp:posOffset></wp:positionV>` +
    `<wp:extent cx="${cx}" cy="${cy}"/><wp:wrapNone/>${properties}${graphic}</wp:anchor></w:drawing>`
  );
}

function tableXml(writer: Writer, table: Table, place: { left: number } | { x: number; y: number }): string {
  const border = table.ruled ? '<w:tblBorders>' + ["top", "left", "bottom", "right", "insideH", "insideV"].map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="000000"/>`).join("") + "</w:tblBorders>" : "";
  const floating = "x" in place ? `<w:tblpPr w:leftFromText="0" w:rightFromText="0" w:vertAnchor="page" w:horzAnchor="page" w:tblpX="${twips(place.x)}" w:tblpY="${twips(place.y)}"/>` : "";
  const total = table.columns.reduce((sum, w) => sum + w, 0);
  const properties =
    `<w:tblPr>${floating}<w:tblW w:w="${twips(total)}" w:type="dxa"/>` +
    ("left" in place && place.left > 0.5 ? `<w:tblInd w:w="${twips(place.left)}" w:type="dxa"/>` : "") +
    `${border}<w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="60" w:type="dxa"/><w:right w:w="60" w:type="dxa"/></w:tblCellMar></w:tblPr>`;
  const grid = `<w:tblGrid>${table.columns.map((w) => `<w:gridCol w:w="${twips(w)}"/>`).join("")}</w:tblGrid>`;
  const rows = table.rows.map((rowHeight, row) => {
    let cells = "";
    for (let column = 0; column < table.columns.length; ) {
      // A cell that starts here; or one from a row above that reaches down through this one.
      const own = table.cells.find((c) => c.row === row && c.column === column);
      const above = own ? undefined : table.cells.find((c) => c.column === column && c.row < row && c.row + c.rowSpan > row);
      const cell = own ?? above;
      const span = cell?.columnSpan ?? 1;
      const cellWidth = table.columns.slice(column, column + span).reduce((sum, w) => sum + w, 0);
      const merge = cell && cell.rowSpan > 1 ? (own ? '<w:vMerge w:val="restart"/>' : "<w:vMerge/>") : "";
      const shade = own?.fill !== undefined ? `<w:shd w:val="clear" w:color="auto" w:fill="${hex(own.fill)}"/>` : "";
      const inner = own?.paragraphs.length ? own.paragraphs.map((p) => paragraphXml(writer, p, { plain: true })).join("") : "<w:p/>";
      cells += `<w:tc><w:tcPr><w:tcW w:w="${twips(cellWidth)}" w:type="dxa"/>${span > 1 ? `<w:gridSpan w:val="${span}"/>` : ""}${merge}${shade}</w:tcPr>${inner}</w:tc>`;
      column += span;
    }
    return `<w:tr><w:trPr><w:trHeight w:val="${twips(rowHeight)}" w:hRule="atLeast"/></w:trPr>${cells}</w:tr>`;
  });
  return `<w:tbl>${properties}${grid}${rows.join("")}</w:tbl>`;
}

const sameWords = (a: Paragraph, b: Paragraph) => text(a).replace(/\d+/g, "#") === text(b).replace(/\d+/g, "#");

/**
 * The running heads that are real: on a document of several pages, those
 * that stand on more than one of them. The rest go back among their page's
 * text, where they came from: a title at the top of one page is no header.
 */
function settleRunning(pages: PageLayout[]): { header: Paragraph[]; footer: Paragraph[] } {
  const settle = (side: "header" | "footer") => {
    const kept: Paragraph[] = [];
    pages.forEach((page, n) => {
      const real = page[side].filter((p) => pages.length === 1 || pages.some((other, m) => m !== n && other[side].some((q) => sameWords(p, q))));
      const stray = page[side].filter((p) => !real.includes(p));
      if (side === "header") page.blocks.unshift(...stray);
      else page.blocks.push(...stray);
      if (!kept.length && real.length) kept.push(...real);
    });
    return kept;
  };
  return { header: settle("header"), footer: settle("footer") };
}

function sectionXml(page: PageLayout, exact: boolean, references = ""): string {
  const margin = (points: number) => twips(Math.max(18, Math.min(points, 144)));
  const m = exact ? { top: 360, right: 360, bottom: 360, left: 360 } : { top: margin(page.margins.top), right: margin(page.margins.right), bottom: margin(page.margins.bottom), left: margin(page.margins.left) };
  const wide = page.width > page.height ? ' w:orient="landscape"' : "";
  return `<w:sectPr>${references}<w:pgSz w:w="${twips(page.width)}" w:h="${twips(page.height)}"${wide}/><w:pgMar w:top="${m.top}" w:right="${m.right}" w:bottom="${m.bottom}" w:left="${m.left}" w:header="${Math.min(m.top, 360)}" w:footer="${Math.min(m.bottom, 360)}" w:gutter="0"/></w:sectPr>`;
}

const LIST_FORMAT: Record<ListKind, string> = { bullet: "bullet", decimal: "decimal", lowerLetter: "lowerLetter", upperLetter: "upperLetter", lowerRoman: "lowerRoman", upperRoman: "upperRoman" };

function numberingXml(lists: Writer["lists"]): string {
  const abstracts = lists.map((list, i) => {
    const level =
      list.kind === "bullet"
        ? '<w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/>'
        : `<w:numFmt w:val="${LIST_FORMAT[list.kind]}"/><w:lvlText w:val="${xml(list.form)}"/><w:lvlJc w:val="left"/>`;
    return `<w:abstractNum w:abstractNumId="${i}"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="${list.start}"/>${level}<w:pPr><w:ind w:left="360" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>`;
  });
  const numbers = lists.map((_, i) => `<w:num w:numId="${i + 1}"><w:abstractNumId w:val="${i}"/></w:num>`);
  return `${XML_HEAD}<w:numbering xmlns:w="${W}">${abstracts.join("")}${numbers.join("")}</w:numbering>`;
}

function stylesXml(font: string, body: number): string {
  // A heading's style is not bold: each run says for itself whether it is, and one that says nothing must stay as light as it is on the page.
  const heading = (n: number, size: number) =>
    `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>` +
    `<w:pPr><w:keepNext/><w:outlineLvl w:val="${n - 1}"/></w:pPr><w:rPr><w:sz w:val="${Math.round(size * 2)}"/><w:szCs w:val="${Math.round(size * 2)}"/></w:rPr></w:style>`;
  return (
    `${XML_HEAD}<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr>` +
    `<w:rFonts w:ascii="${xml(font)}" w:hAnsi="${xml(font)}" w:eastAsia="${xml(font)}" w:cs="${xml(font)}"/><w:sz w:val="${Math.round(body * 2)}"/><w:szCs w:val="${Math.round(body * 2)}"/>` +
    '</w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
    heading(1, body * 1.8) +
    heading(2, body * 1.4) +
    heading(3, body * 1.15) +
    '<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/></w:style>' +
    "</w:styles>"
  );
}

/** Whether the text at the end of one page runs on into the start of the next: the sentence is not over. */
function runsOn(last: Block | undefined, first: Block | undefined): boolean {
  if (last?.kind !== "paragraph" || first?.kind !== "paragraph" || last.heading || first.heading || first.marker) return false;
  const [end, start] = [text(last).trimEnd(), text(first).trimStart()];
  const [a, b] = [last.runs[last.runs.length - 1], first.runs[0]];
  return !/[.!?:;"”’)\]]$/.test(end) && /^[a-zà-ÿ]/.test(start) && !!a && !!b && a.size === b.size && a.font === b.font;
}

/** A Word document of these pages. `body` is the size of their ordinary text. */
export function wordDocument(pages: PageLayout[], numbers: number[], options: WordExport, body: number): Uint8Array {
  if (!pages.length) throw new Error("There are no pages to export.");
  // Each page's layout is changed as it is written; the caller's stays as it was.
  pages = pages.map((page) => ({ ...page, blocks: [...page.blocks], header: [...page.header], footer: [...page.footer] }));
  const fonts = new Map<string, number>();
  for (const page of pages) for (const block of page.blocks) if (block.kind === "paragraph") for (const run of block.runs) fonts.set(run.font, (fonts.get(run.font) ?? 0) + run.text.length);
  const font = [...fonts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "Arial";
  const writer: Writer = { pack: new Package(), relations: [], lists: [], open: null, drawings: 0, options, body, font };
  const exact = options.layout === "exact";
  const running = settleRunning(pages);
  if (options.noPictures) for (const page of pages) page.blocks = page.blocks.filter((b) => b.kind !== "picture");

  const parts: string[] = [];
  pages.forEach((page, n) => {
    // Somewhere for links to this page to lead.
    const bookmark = `<w:bookmarkStart w:id="${n}" w:name="page${numbers[n] + 1}"/><w:bookmarkEnd w:id="${n}"/>`;
    const out: string[] = [];
    let marked = false;
    const mark = () => (marked ? undefined : ((marked = true), bookmark));
    if (exact) {
      for (const block of page.blocks) {
        if (block.kind === "paragraph") {
          const slack = block.runs.reduce((most, r) => Math.max(most, r.size), 0) * 0.6;
          out.push(paragraphXml(writer, block, { frame: { x: block.box[0], y: block.box[1], width: block.box[2] - block.box[0] + slack }, lead: mark() }));
        } else if (block.kind === "table") {
          out.push(tableXml(writer, block, { x: block.box[0], y: block.box[1] }), "<w:p/>");
        } else {
          out.push(`<w:p>${mark() ?? ""}<w:r>${drawingXml(writer, block, { x: block.box[0], y: block.box[1] })}</w:r></w:p>`);
        }
      }
      if (!marked) out.push(`<w:p>${bookmark}</w:p>`);
    } else {
      const content = [page.margins.left, page.width - page.margins.right];
      for (const block of page.blocks) {
        if (block.kind === "paragraph") {
          out.push(paragraphXml(writer, block, { lead: mark() }));
        } else if (block.kind === "table") {
          writer.open = null;
          out.push(tableXml(writer, block, { left: Math.max(0, block.box[0] - content[0]) }));
        } else {
          writer.open = null;
          // Where the picture stood across the text decides how it is set: at the left, in the middle or at the right.
          const [gapLeft, gapRight] = [block.box[0] - content[0], content[1] - block.box[2]];
          const align = Math.abs(gapLeft - gapRight) < 12 && gapLeft > 12 ? "center" : gapRight < gapLeft / 3 ? "right" : "left";
          out.push(`<w:p><w:pPr><w:spacing w:before="120" w:after="120"/>${align === "left" ? (gapLeft > 0.5 ? `<w:ind w:left="${twips(gapLeft)}"/>` : "") : `<w:jc w:val="${align}"/>`}</w:pPr>${mark() ?? ""}<w:r>${drawingXml(writer, block)}</w:r></w:p>`);
        }
      }
      if (!marked) out.push(`<w:p>${bookmark}</w:p>`);
    }
    const next = pages[n + 1];
    if (next) {
      const sized = Math.abs(next.width - page.width) > 1 || Math.abs(next.height - page.height) > 1;
      const stoppedShort = page.blocks.length > 0 && page.height - page.margins.bottom < page.height * 0.75;
      if (sized || exact) {
        // A new section for a page of another size, and for every page that is laid out by position.
        out.push(`<w:p><w:pPr>${sectionXml(page, exact)}</w:pPr></w:p>`);
      } else if (stoppedShort && !runsOn(page.blocks[page.blocks.length - 1], next.blocks[0])) {
        // The page ended well short of its foot on purpose: the next starts a new one.
        out.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
      } else if (runsOn(page.blocks[page.blocks.length - 1], next.blocks[0])) {
        // A paragraph cut in two by the foot of the page is one again.
        const last = page.blocks[page.blocks.length - 1] as Paragraph;
        const first = next.blocks[0] as Paragraph;
        const joined = text(last).trimEnd();
        const mended = /[A-Za-zÀ-ÿ]-$/.test(joined);
        const runs = last.runs.map((r) => ({ ...r }));
        runs[runs.length - 1].text = mended ? runs[runs.length - 1].text.trimEnd().slice(0, -1) : `${runs[runs.length - 1].text.trimEnd()} `;
        first.runs = [...runs, ...first.runs];
        first.before = last.before;
        first.indent = last.indent;
        first.firstLine = last.firstLine;
        out.pop();
      }
    }
    parts.push(...out);
  });

  let references = "";
  if (options.headers) {
    const part = (side: "header" | "footer", list: Paragraph[]) => {
      if (!list.length) return;
      const tag = side === "header" ? "hdr" : "ftr";
      // Pieces at the left, middle and right of the line become one line with tabs between.
      const inner = list.map((p) => paragraphXml(writer, { ...p, before: 0, indent: 0, firstLine: 0, marker: undefined, heading: undefined }, { plain: true, pageNumber: true })).join("");
      writer.pack.add(`word/${side}1.xml`, `${XML_HEAD}<w:${tag} ${NAMESPACES}>${inner}</w:${tag}>`, `application/vnd.openxmlformats-officedocument.wordprocessingml.${side}+xml`);
      references += `<w:${side}Reference w:type="default" r:id="${relate(writer, REL_TYPE[side], `${side}1.xml`)}"/>`;
    };
    part("header", running.header);
    part("footer", running.footer);
  }
  const last = pages[pages.length - 1];
  const bodyXml = `${parts.join("")}${sectionXml(last, exact, references)}`;
  writer.pack.add("word/document.xml", `${XML_HEAD}<w:document ${NAMESPACES}><w:body>${bodyXml}</w:body></w:document>`, "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml");
  writer.pack.add("word/styles.xml", stylesXml(font, body), "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml");
  relate(writer, REL_TYPE.styles, "styles.xml");
  // Says the document is laid out as present-day Word does, so that Word does not open it in its mode for old files.
  writer.pack.add(
    "word/settings.xml",
    `${XML_HEAD}<w:settings xmlns:w="${W}"><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`,
    "application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml",
  );
  relate(writer, REL_TYPE.settings, "settings.xml");
  if (writer.lists.length) {
    writer.pack.add("word/numbering.xml", numberingXml(writer.lists), "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml");
    relate(writer, REL_TYPE.numbering, "numbering.xml");
  }
  writer.pack.add("word/_rels/document.xml.rels", relations(writer.relations));
  writer.pack.add("_rels/.rels", relations([{ id: "rId1", type: REL_TYPE.document, target: "word/document.xml" }]));
  return writer.pack.build();
}
