/// Writing an Excel workbook from the tables, or everything, on the pages.
import type { ExcelExport, PageLayout, Paragraph, Table } from "./convert-types";
import { hex, Package, REL_TYPE, relations, xml, XML_HEAD } from "./office";

const S = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

/** What a cell holds: text, or a number with the way it is shown. */
export type CellValue = { text: string } | { number: number; format: string };

interface Cell {
  value: CellValue;
  bold?: boolean;
  italic?: boolean;
  fill?: number;
  align?: "center" | "right";
  /** How many columns and rows it covers; 1 when absent. */
  across?: number;
  down?: number;
  wrap?: boolean;
}

interface Sheet {
  name: string;
  /** Rows of cells; a hole is an empty cell. */
  rows: (Cell | undefined)[][];
  /** Widths of the columns, in points, where known. */
  widths: number[];
}

const say = (paragraphs: Paragraph[]) => paragraphs.map((p) => (p.marker ? `${p.marker} ` : "") + p.runs.map((r) => r.text).join("")).join("\n");

/** Which mark a column of text uses for decimals: the one that is followed by other than three digits somewhere. */
export function decimalMark(texts: string[]): "." | "," {
  let [point, comma] = [0, 0];
  for (const text of texts) {
    const t = text.trim();
    if (!/^[-+(]?[$€£¥]?\s?[\d.,\s'’]*\d\)?\s?[%$€£¥]?$/.test(t)) continue;
    const last = /([.,])(\d+)\D*$/.exec(t);
    if (!last) continue;
    // A mark before other than three digits, or the last of two different marks, is the decimal one.
    const other = last[1] === "." ? "," : ".";
    if (last[2].length !== 3 || t.includes(other)) last[1] === "." ? point++ : comma++;
  }
  return comma > point ? "," : ".";
}

/** A cell's text as a number, a percentage or a date when it reads as one; else as text. */
export function readValue(text: string, decimal: "." | ","): CellValue {
  const t = text.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (iso) {
    const [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
    const date = Date.UTC(y, m - 1, d);
    // Only a day that exists; counted as Excel counts days, from the last day of 1899.
    if (y >= 1900 && new Date(date).getUTCMonth() === m - 1) return { number: Math.round((date - Date.UTC(1899, 11, 30)) / 86400000), format: "yyyy-mm-dd" };
  }
  const match = /^(\()?([-+−–])?\s?([$€£¥])?\s?([-+−–])?(\d[\d.,\s'’]*|[.,]\d+)\s?([$€£¥]|%)?(\))?$/.exec(t);
  if (!match || (match[1] ? !match[7] : !!match[7])) return { text };
  let digits = match[5].replace(/[\s'’]/g, "");
  const group = decimal === "." ? "," : ".";
  // Groups of thousands must be groups of three; anything else is not a number written this way (a date, a version, a part number).
  const [whole, fraction, ...more] = digits.split(decimal);
  if (more.length) return { text };
  if (whole.includes(group) && !new RegExp(`^\\d{1,3}(\\${group}\\d{3})+$`).test(whole)) return { text };
  // A long run of digits that starts with a zero is a code, not a count.
  if (/^0\d/.test(whole) || whole.replace(/\D/g, "").length > 15) return { text };
  digits = whole.split(group).join("") + (fraction !== undefined ? `.${fraction}` : "");
  let value = Number(digits);
  if (!Number.isFinite(value)) return { text };
  if (match[1] || match[2] || match[4]) value = match[2] === "+" || match[4] === "+" ? value : -value;
  const places = fraction?.length ?? 0;
  const grouped = whole.includes(group);
  let format = (grouped ? "#,##0" : "0") + (places ? `.${"0".repeat(places)}` : "");
  const sign = match[3] ?? (match[6] !== "%" ? match[6] : undefined);
  if (match[6] === "%") {
    value /= 100;
    format = `0${places ? `.${"0".repeat(places)}` : ""}%`;
  } else if (sign) {
    const quoted = sign === "$" ? "$" : `"${sign}"`;
    format = match[3] ? `${quoted}${format}` : `${format}${quoted}`;
  }
  return format === "0" ? { number: value, format: "General" } : { number: value, format };
}

/** The cells of a table, in a grid starting at a row and column of a sheet. */
function place(sheet: Sheet, table: Table, top: number, options: ExcelExport): void {
  const texts = table.cells.map((c) => say(c.paragraphs));
  const decimal = options.decimal ?? decimalMark(texts);
  table.cells.forEach((cell, i) => {
    const text = texts[i];
    const first = cell.paragraphs[0];
    const runs = cell.paragraphs.flatMap((p) => p.runs).filter((r) => r.text.trim());
    const value = options.typed && cell.paragraphs.length <= 1 ? readValue(text, decimal) : { text };
    const row = (sheet.rows[top + cell.row] ??= []);
    row[cell.column] = {
      value,
      bold: runs.length > 0 && runs.every((r) => r.bold),
      italic: runs.length > 0 && runs.every((r) => r.italic),
      fill: cell.fill,
      // Numbers stand at the right of their own accord.
      align: first?.align === "center" ? "center" : first?.align === "right" && "text" in value ? "right" : undefined,
      across: cell.columnSpan,
      down: cell.rowSpan,
      wrap: text.includes("\n"),
    };
  });
  table.columns.forEach((w, c) => (sheet.widths[c] = Math.max(sheet.widths[c] ?? 0, w)));
  for (let r = 0; r < table.rows.length; r++) sheet.rows[top + r] ??= [];
}

const letters = (column: number): string => (column >= 26 ? letters(Math.floor(column / 26) - 1) : "") + String.fromCharCode(65 + (column % 26));

/** A name Excel takes for a sheet: no more than 31 characters, none of the marks it forbids, and not used already. */
function sheetName(wanted: string, taken: Set<string>): string {
  const clean = wanted.replace(/[\\/?*[\]:]/g, " ").replace(/^'+|'+$/g, "").trim().slice(0, 31) || "Sheet";
  let name = clean;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${clean.slice(0, 31 - ` (${n})`.length)} (${n})`;
  taken.add(name.toLowerCase());
  return name;
}

interface Styles {
  fonts: string[];
  fills: string[];
  formats: string[];
  cells: string[];
}

const BUILT_IN: Record<string, number> = { General: 0, "0": 1, "0.00": 2, "#,##0": 3, "#,##0.00": 4, "0%": 9, "0.00%": 10 };

/** The number of the style for a cell, made the first time it is wanted. */
function styleOf(styles: Styles, cell: Cell): number {
  const index = (list: string[], item: string) => (list.includes(item) ? list.indexOf(item) : list.push(item) - 1);
  const font = index(styles.fonts, `<font>${cell.bold ? "<b/>" : ""}${cell.italic ? "<i/>" : ""}<sz val="11"/><name val="Calibri"/><family val="2"/></font>`);
  const fill = cell.fill === undefined ? 0 : index(styles.fills, `<fill><patternFill patternType="solid"><fgColor rgb="FF${hex(cell.fill)}"/><bgColor indexed="64"/></patternFill></fill>`);
  const format = "number" in cell.value ? cell.value.format : "General";
  const formatId = BUILT_IN[format] ?? 164 + index(styles.formats, format);
  const alignment = cell.align || cell.wrap ? `<alignment${cell.align ? ` horizontal="${cell.align}"` : ""} vertical="top"${cell.wrap ? ' wrapText="1"' : ""}/>` : "";
  const xf =
    `<xf numFmtId="${formatId}" fontId="${font}" fillId="${fill}" borderId="0" xfId="0"${formatId ? ' applyNumberFormat="1"' : ""}${font ? ' applyFont="1"' : ""}${fill ? ' applyFill="1"' : ""}` +
    (alignment ? ` applyAlignment="1">${alignment}</xf>` : "/>");
  return index(styles.cells, xf);
}

function stylesXml(styles: Styles): string {
  const formats = styles.formats.length ? `<numFmts count="${styles.formats.length}">${styles.formats.map((f, i) => `<numFmt numFmtId="${164 + i}" formatCode="${xml(f)}"/>`).join("")}</numFmts>` : "";
  return (
    `${XML_HEAD}<styleSheet xmlns="${S}">${formats}` +
    `<fonts count="${styles.fonts.length}">${styles.fonts.join("")}</fonts>` +
    `<fills count="${styles.fills.length}">${styles.fills.join("")}</fills>` +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="${styles.cells.length}">${styles.cells.join("")}</cellXfs>` +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'
  );
}

function sheetXml(sheet: Sheet, styles: Styles): string {
  const merges: string[] = [];
  const rows = sheet.rows.map((row, r) => {
    const cells = (row ?? []).map((cell, c) => {
      if (!cell) return "";
      const at = `${letters(c)}${r + 1}`;
      if ((cell.across ?? 1) > 1 || (cell.down ?? 1) > 1) merges.push(`<mergeCell ref="${at}:${letters(c + (cell.across ?? 1) - 1)}${r + (cell.down ?? 1)}"/>`);
      const style = styleOf(styles, cell);
      if ("number" in cell.value) return `<c r="${at}" s="${style}"><v>${cell.value.number}</v></c>`;
      if (!cell.value.text) return style ? `<c r="${at}" s="${style}"/>` : "";
      return `<c r="${at}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xml(cell.value.text)}</t></is></c>`;
    });
    return cells.some(Boolean) ? `<row r="${r + 1}">${cells.join("")}</row>` : "";
  });
  // A column's width is counted in digits of the ordinary font, about seven pixels each.
  const columns = sheet.widths.map((points, c) => (points ? `<col min="${c + 1}" max="${c + 1}" width="${Math.max(4, Math.min(80, Math.round((points * 96) / 72 / 7 + 1)))}" customWidth="1"/>` : ""));
  return (
    `${XML_HEAD}<worksheet xmlns="${S}">` +
    (columns.some(Boolean) ? `<cols>${columns.join("")}</cols>` : "") +
    `<sheetData>${rows.join("")}</sheetData>` +
    (merges.length ? `<mergeCells count="${merges.length}">${merges.join("")}</mergeCells>` : "") +
    "</worksheet>"
  );
}

/** An Excel workbook of these pages. */
export function excelWorkbook(pages: PageLayout[], numbers: number[], options: ExcelExport): Uint8Array {
  const sheets: Sheet[] = [];
  const taken = new Set<string>();
  if (options.sheets === "tables") {
    pages.forEach((page, n) => {
      const tables = page.blocks.filter((b): b is Table => b.kind === "table");
      tables.forEach((table, t) => {
        const sheet: Sheet = { name: sheetName(`Page ${numbers[n] + 1}${tables.length > 1 ? ` table ${t + 1}` : ""}`, taken), rows: [], widths: [] };
        place(sheet, table, 0, options);
        sheets.push(sheet);
      });
    });
    if (!sheets.length) throw new Error("The program found no tables on these pages.");
  } else {
    pages.forEach((page, n) => {
      const sheet: Sheet = { name: sheetName(`Page ${numbers[n] + 1}`, taken), rows: [], widths: [] };
      for (const block of page.blocks) {
        if (block.kind === "table") {
          place(sheet, block, sheet.rows.length, options);
        } else if (block.kind === "paragraph") {
          const runs = block.runs.filter((r) => r.text.trim());
          sheet.rows.push([{ value: { text: say([block]) }, bold: !!block.heading || (runs.length > 0 && runs.every((r) => r.bold)), italic: runs.length > 0 && runs.every((r) => r.italic) }]);
        }
        // Pictures have no place in a grid of cells.
      }
      sheets.push(sheet);
    });
  }

  const styles: Styles = {
    fonts: ['<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>'],
    // Excel keeps the first two fills for itself.
    fills: ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'],
    formats: [],
    cells: ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'],
  };
  const pack = new Package();
  const rels = sheets.map((_, i) => ({ id: `rId${i + 1}`, type: REL_TYPE.worksheet, target: `worksheets/sheet${i + 1}.xml` }));
  sheets.forEach((sheet, i) => pack.add(`xl/worksheets/sheet${i + 1}.xml`, sheetXml(sheet, styles), "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"));
  pack.add(
    "xl/workbook.xml",
    `${XML_HEAD}<workbook xmlns="${S}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>` +
      sheets.map((sheet, i) => `<sheet name="${xml(sheet.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("") +
      "</sheets></workbook>",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
  );
  pack.add("xl/styles.xml", stylesXml(styles), "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml");
  pack.add("xl/_rels/workbook.xml.rels", relations([...rels, { id: `rId${sheets.length + 1}`, type: REL_TYPE.styles, target: "styles.xml" }]));
  pack.add("_rels/.rels", relations([{ id: "rId1", type: REL_TYPE.document, target: "xl/workbook.xml" }]));
  return pack.build();
}
