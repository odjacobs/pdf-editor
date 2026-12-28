/// A form's data on its own: writing it to a file, filling a form in from one,
/// and putting fields back to their defaults. The reading and writing of PDF
/// field values is xfdf.ts's, so a form behaves the same whichever format the
/// data came in.
///
/// The functions change the open document directly; making an import or a
/// reset one undo step is the caller's business.
import type * as MuPDF from "mupdf";
import type { FormDataFormat, FormImportResult } from "./form-types";
import { exportFdf, exportXfdf, fieldValues, formFields, importFdf, importXfdf, setFields } from "./xfdf";

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;
type Field = ReturnType<typeof formFields>[number];
type Wanted = { name: string; values: string[] };

export interface FormDataEntry {
  name: string;
  type: "text" | "checkbox" | "radio" | "combo" | "list";
  values: string[];
}

const READ_ONLY = 1;
const RADIO = 1 << 15;
const PUSHBUTTON = 1 << 16;
const COMBO = 1 << 17;
const MULTI_SELECT = 1 << 21;
/** What joins the values of a multiple selection in one CSV or text cell. */
const JOIN = "; ";
/** Larger CSV, text, JSON or XFDF than this (in bytes) is refused unread. */
const MAX_TEXT = 40 * 1024 * 1024;
const UNREADABLE = "The program cannot read form data from this file: ";
const BOM = "\u{feff}";

const holdsData = (f: Field) => f.type !== "Sig" && !(f.type === "Btn" && f.flags & PUSHBUTTON);
const isMultiSelect = (f: Field) => f.type === "Ch" && !(f.flags & COMBO) && !!(f.flags & MULTI_SELECT);

/** The fields that carry data, one entry for each name, in document order. */
export function formDataSummary(doc: Doc): FormDataEntry[] {
  const flags = new Map(formFields(doc).map((f) => [f.name, f.flags]));
  const out = new Map<string, FormDataEntry>();
  for (const { name, type, values } of fieldValues(doc)) {
    const ff = flags.get(name) ?? 0;
    const kind = type === "Btn" ? (ff & RADIO ? "radio" : "checkbox") : type === "Ch" ? (ff & COMBO ? "combo" : "list") : "text";
    out.set(name, { name, type: kind, values });
  }
  return [...out.values()];
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/**
 * The form's data as a file: the values of the fields that carry data, and no
 * comments. `fileName` is the PDF's name, which FDF and XFDF record.
 */
export function exportFormData(doc: Doc, format: FormDataFormat, fileName?: string): Uint8Array {
  const encoder = new TextEncoder();
  if (format === "fdf") return exportFdf(doc, { fileName, fieldsOnly: true });
  if (format === "xfdf") return encoder.encode(exportXfdf(doc, { fileName, fieldsOnly: true }));

  const entries = formDataSummary(doc);
  if (format === "json") {
    // Written by hand: an object would move names such as "2" to the front.
    const lines = entries.map(({ name, values }) => {
      const value = values.length > 1 ? values : (values[0] ?? "");
      return "  " + JSON.stringify(name) + ": " + JSON.stringify(value, null, 2).replace(/\n/g, "\n  ");
    });
    return encoder.encode(lines.length ? "{\n" + lines.join(",\n") + "\n}\n" : "{}\n");
  }

  const cell =
    format === "csv"
      ? (v: string) => (/[",\r\n\t]/.test(v) || (v === "" && entries.length === 1) ? '"' + v.replace(/"/g, '""') + '"' : v)
      : (v: string) => v.replace(/\r\n|[\t\r\n]/g, " ");
  const row = (cells: string[]) => cells.map(cell).join(format === "csv" ? "," : "\t") + "\r\n";
  return encoder.encode(BOM + row(entries.map((e) => e.name)) + row(entries.map((e) => e.values.join(JOIN))));
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** The text of a file, going by its byte order mark; null when it is not the Unicode it should be. */
function decodeUnicode(bytes: Uint8Array): string | null {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  try {
    // The decoder drops the byte order mark.
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Rows of cells from comma-separated text (RFC 4180), with CRLF, LF or CR line ends. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let at = 0;
  const endsCell = () => at >= text.length || text[at] === "," || text[at] === "\r" || text[at] === "\n";
  while (at < text.length) {
    let cell = "";
    if (text[at] === '"') {
      at++;
      for (;;) {
        const quote = text.indexOf('"', at);
        if (quote < 0) throw new Error("a quotation mark is not closed");
        cell += text.slice(at, quote);
        at = quote + 1;
        if (text[at] !== '"') break;
        cell += '"';
        at++;
      }
      if (!endsCell()) throw new Error("there is text after a closing quotation mark");
    } else {
      const start = at;
      while (!endsCell()) at++;
      cell = text.slice(start, at);
    }
    row.push(cell);
    if (text[at] === ",") {
      at++;
      if (at < text.length) continue;
      // A comma at the very end has one more, empty, cell after it.
      row.push("");
    }
    if (text[at] === "\r") at++;
    if (text[at] === "\n") at++;
    rows.push(row);
    row = [];
  }
  return rows;
}

/** Tab-separated text has no quoting: every character between tabs is the value. */
function parseTabbed(text: string): string[][] {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => line.split("\t"));
}

/** The names and values in the first data row of CSV or tab-separated text. */
function readTable(text: string, extension: string, skipped: string[]): Wanted[] {
  // Tabs or commas, going by the first line outside quotation marks.
  const firstLine = text.slice(0, 100_000).replace(/"(?:[^"]|"")*"/g, "").split(/[\r\n]/)[0];
  const tabbed = firstLine.includes("\t") || (extension === "txt" && !firstLine.includes(","));
  let rows = tabbed ? parseTabbed(text) : parseCsv(text);
  const names = rows[0] ?? [];
  // With several columns a blank line says nothing; with one it is an empty value.
  if (names.length > 1) rows = rows.filter((r) => r.length > 1 || r[0] !== "");
  if (rows.length < 2) throw new Error("it must have a row of field names and a row of values");
  const values = rows[1];
  const further = rows.length - 2;
  if (further) skipped.push("The program used only the first row of values. It ignored " + further + (further === 1 ? " more row." : " more rows."));
  if (values.length > names.length) skipped.push("The row of values is longer than the row of names. The program ignored the extra values.");

  const seen = new Set<string>();
  const out: Wanted[] = [];
  names.forEach((name, i) => {
    const value = values[i];
    if (seen.has(name)) skipped.push("Field " + JSON.stringify(name) + ": the file names it two times. The program used the first value.");
    else if (value === undefined) skipped.push("Field " + JSON.stringify(name) + ": the file has no value for it");
    else if (name !== "" || value !== "") out.push({ name, values: [value] });
    seen.add(name);
  });
  return out;
}

function readJson(data: object, skipped: string[]): Wanted[] {
  const text = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);
  return Object.entries(data).flatMap(([name, value]) => {
    const values = (Array.isArray(value) ? value : [value]).map(text);
    if (values.every((v) => v !== null)) return [{ name, values: values as string[] }];
    skipped.push("Field " + JSON.stringify(name) + ": its value is not text");
    return [];
  });
}

function textOfValue(o: Obj): string {
  if (o.isName()) return o.asName();
  if (o.isString()) return o.asString();
  if (!o.isStream()) return "";
  const buffer = o.readStream();
  const text = buffer.asString();
  buffer.destroy();
  return text;
}

/** The stored values of a choice field's options. */
function choices(field: Field): string[] {
  const options = field.node.getInheritable("Opt");
  return Array.from({ length: options.isArray() ? options.length : 0 }, (_, i) => {
    const option = options.get(i);
    return textOfValue(option.isArray() ? option.get(0) : option);
  });
}

/** Give fields the values of a CSV, text or JSON file, through the code XFDF import uses. */
function fill(doc: Doc, wanted: Wanted[], joined: boolean, skipped: string[]): number {
  const fields = new Map(formFields(doc).map((f) => [f.name, f]));
  const usable = wanted.flatMap(({ name, values }) => {
    const field = fields.get(name);
    if (field && isMultiSelect(field)) {
      // A choice that itself contains "; " is taken whole.
      if (joined && !choices(field).includes(values[0])) values = values[0].split(JOIN);
    } else if (field && holdsData(field) && values.length > 1) {
      skipped.push("Field " + JSON.stringify(name) + ": it can have only one value, but the file gives " + values.length);
      return [];
    }
    return [{ name, values }];
  });
  return setFields(doc, usable, skipped);
}

function read(doc: Doc, bytes: Uint8Array, extension: string): FormImportResult {
  const start = new TextDecoder("latin1").decode(bytes.subarray(0, 1024)).replace(/^(\xef\xbb\xbf)?\s*/, "");
  if (start.startsWith("%FDF-")) {
    const { fieldsSet, skipped } = importFdf(doc, bytes, { fieldsOnly: true });
    return { set: fieldsSet, skipped };
  }
  if (start.startsWith("%PDF-")) throw new Error("it is a PDF, not a data file");
  if (bytes.length > MAX_TEXT) throw new Error("it is too large");

  const skipped: string[] = [];
  const delimited = extension === "csv" || extension === "txt";
  let text = decodeUnicode(bytes);
  const unicode = text !== null;
  // Spreadsheet programs often save CSV in the Windows code page.
  text ??= new TextDecoder("windows-1252").decode(bytes);
  if (text.includes("\0")) throw new Error("it is not a text file");
  const trimmed = text.trimStart();
  if (!trimmed) throw new Error("it is empty");
  const needUnicode = () => {
    if (!unicode) throw new Error("its text is not in UTF-8 or UTF-16");
  };

  const root = /^(?:\s|<\?[\s\S]*?\?>|<!--[\s\S]*?-->)*<([^\s/>!?]+)/.exec(trimmed)?.[1];
  const isXfdf = root?.slice(root.indexOf(":") + 1) === "xfdf";
  if (isXfdf || /^<[?!]/.test(trimmed) || (trimmed.startsWith("<") && !delimited)) {
    needUnicode();
    const result = importXfdf(doc, text, { fieldsOnly: true });
    return { set: result.fieldsSet, skipped: result.skipped };
  }

  if (trimmed.startsWith("{")) {
    let data: object | undefined;
    try {
      data = JSON.parse(trimmed) as object;
    } catch (err) {
      // A table whose first name starts with a brace is still a table.
      if (!delimited) throw new Error("it is damaged JSON (" + (err as Error).message + ")");
    }
    if (data) {
      needUnicode();
      const wanted = readJson(data, skipped);
      return { set: fill(doc, wanted, false, skipped), skipped };
    }
  }

  if (!unicode) skipped.push("The file is not in UTF-8. The program read it as Western European (Windows) text.");
  const wanted = readTable(text, extension, skipped);
  return { set: fill(doc, wanted, true, skipped), skipped };
}

/**
 * Fill the form in from a data file. The format is told from the contents, and
 * from the file's name only where they leave it open. Comments in an FDF or
 * XFDF file are ignored.
 *
 * Read-only fields are filled in too, as Acrobat does: read-only stops the
 * person typing, not the data. Each one whose value changed is noted in
 * `skipped`, though it was not skipped.
 */
export function importFormData(doc: Doc, bytes: Uint8Array, fileName?: string): FormImportResult {
  const readOnly = new Set(formFields(doc).filter((f) => holdsData(f) && f.flags & READ_ONLY).map((f) => f.name));
  const lockedValues = () =>
    new Map(readOnly.size ? fieldValues(doc).filter((f) => readOnly.has(f.name)).map((f) => [f.name, JSON.stringify(f.values)]) : []);
  const before = lockedValues();

  let result: FormImportResult;
  try {
    result = read(doc, bytes, fileName?.split(".").pop()?.toLowerCase() ?? "");
  } catch (err) {
    throw new Error(UNREADABLE + (err as Error).message);
  }
  for (const [name, value] of lockedValues()) {
    if (before.get(name) !== value) result.skipped.push("Field " + JSON.stringify(name) + ": it is read-only, but the program filled it.");
  }
  return result;
}

// ---------------------------------------------------------------------------
// Resetting
// ---------------------------------------------------------------------------

/** A field's default, in the terms setFields takes: empty or Off when it has none. */
function defaultOf(field: Field): string[] {
  const dv = field.node.getInheritable("DV");
  const values = dv.isArray() ? Array.from({ length: dv.length }, (_, i) => textOfValue(dv.get(i))) : dv.isNull() ? [] : [textOfValue(dv)];
  if (field.type !== "Btn") return values.length ? values : [""];
  const value = values[0] || "Off";
  // A state named by a number stands for that entry of /Opt, as in /V.
  const options = choices(field);
  return [/^\d+$/.test(value) ? (options[Number(value)] ?? value) : value];
}

/**
 * Put every field, or those named, back to its default value, or to empty (Off
 * for check boxes and radio buttons) when it has none. A name also stands for
 * the fields under it in a hierarchy. Push buttons and signatures are left
 * alone; read-only fields are reset like any other. A default that a choice
 * field does not offer is not applied. Returns how many fields changed.
 */
export function resetForm(doc: Doc, names?: string[]): number {
  const current = new Map(fieldValues(doc).map((f) => [f.name, f.values]));
  const same = (values: string[]) => JSON.stringify(values.length ? values : [""]);
  const wanted = new Map<string, string[]>();
  for (const field of formFields(doc)) {
    if (!holdsData(field) || (names && !names.some((n) => field.name === n || field.name.startsWith(n + ".")))) continue;
    const values = defaultOf(field);
    if (same(current.get(field.name) ?? []) !== same(values)) wanted.set(field.name, values);
  }
  return setFields(doc, [...wanted].map(([name, values]) => ({ name, values })), []);
}
