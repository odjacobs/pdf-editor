/// Reading a portfolio out of an open PDF: the EmbeddedFiles name tree, the
/// collection dictionary and its folders.
import type * as MuPDF from "mupdf";
import type { PortfolioField, PortfolioFieldKind, PortfolioFile, PortfolioFolder, PortfolioInfo, PortfolioSort, PortfolioValue, PortfolioView } from "./portfolio-types";

/** Far deeper than any real tree; stops a damaged file that nests without end. */
const MAX_DEPTH = 64;

export const textOf = (obj: MuPDF.PDFObject): string => (obj.isString() ? obj.asString() : "");

/** A PDF date as ISO 8601, or null when it is not one. */
export function isoDate(text: string): string | null {
  const m = /^(?:D:)?(\d{4})(\d\d)?(\d\d)?(\d\d)?(\d\d)?(\d\d)?\s*(?:Z|([+-])(\d\d)'?(\d\d)?)?/.exec(text);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i] ?? (i < 4 ? 1 : 0)));
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second);
  // Out-of-range parts would roll over into some other date.
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return null;
  const offset = m[7] ? (m[7] === "+" ? 1 : -1) * (Number(m[8]) * 60 + Number(m[9] ?? 0)) : 0;
  return new Date(date.getTime() - offset * 60_000).toISOString();
}

/** An ISO 8601 date as a PDF date, in universal time. */
export function pdfDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) throw new Error(`This is not a date: ${iso}.`);
  return `D:${date.toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`;
}

/** The Subtype names of ISO 32000-1, Table 157, and CompressedSize from extension level 3. */
export const SUBTYPES: Record<PortfolioFieldKind, string> = {
  text: "S",
  date: "D",
  number: "N",
  fileName: "F",
  description: "Desc",
  size: "Size",
  created: "CreationDate",
  modified: "ModDate",
  compressedSize: "CompressedSize",
};
const KINDS = new Map(Object.entries(SUBTYPES).map(([kind, name]) => [name, kind as PortfolioFieldKind]));

/** Whether files keep their own values for a column of this kind. */
export const ownValues = (kind: PortfolioFieldKind) => kind === "text" || kind === "date" || kind === "number";

/** The columns a collection with no schema is shown with. */
export const USUAL_FIELDS: PortfolioField[] = [
  { key: "name", name: "Name", kind: "fileName", visible: true, editable: true },
  { key: "description", name: "Description", kind: "description", visible: true, editable: true },
  { key: "size", name: "Size", kind: "size", visible: true, editable: false },
  { key: "modified", name: "Modified", kind: "modified", visible: true, editable: false },
];

export const root = (doc: MuPDF.PDFDocument) => doc.getTrailer().get("Root");

// ---- The name tree --------------------------------------------------------------

/** One entry of the EmbeddedFiles name tree. */
export interface Entry {
  key: string;
  /** The key as it is in the file, kept so that an entry left alone is written back as it was. */
  keyObject: MuPDF.PDFObject;
  spec: MuPDF.PDFObject;
  /** The key and which entry with that key this is, as the Attachments panel counts them. */
  id: string;
}

export function entries(doc: MuPDF.PDFDocument): Entry[] {
  const found: Entry[] = [];
  const seen = new Set<number>();
  const keys = new Map<string, number>();
  function walk(node: MuPDF.PDFObject, depth: number) {
    if (depth > MAX_DEPTH || !node.isDictionary()) return;
    if (node.isIndirect()) {
      if (seen.has(node.asIndirect())) return;
      seen.add(node.asIndirect());
    }
    const names = node.get("Names");
    if (names.isArray()) {
      for (let i = 0; i + 1 < names.length; i += 2) {
        const keyObject = names.get(i);
        const key = textOf(keyObject);
        const nth = keys.get(key) ?? 0;
        keys.set(key, nth + 1);
        found.push({ key, keyObject, spec: names.get(i + 1), id: `${nth}:${key}` });
      }
    }
    const kids = node.get("Kids");
    if (kids.isArray()) for (let i = 0; i < kids.length; i++) walk(kids.get(i), depth + 1);
  }
  walk(root(doc).get("Names", "EmbeddedFiles"), 0);
  return found;
}

/** The stream holding a file's contents, or null when the specification embeds none. */
export function streamOf(spec: MuPDF.PDFObject): MuPDF.PDFObject | null {
  if (!spec.isDictionary()) return null;
  const files = spec.get("EF");
  if (!files.isDictionary()) return null;
  for (const key of ["UF", "F", "Unix", "Mac", "DOS"]) {
    const stream = files.get(key);
    if (stream.isStream()) return stream;
  }
  return null;
}

// ---- Folders --------------------------------------------------------------------

export interface Folder extends PortfolioFolder {
  object: MuPDF.PDFObject;
}

/**
 * The folder tree: the root's id and dictionary, and every folder under it,
 * each after its parent. A file is put in a folder by its key in the name
 * tree starting with the folder's id in angle brackets.
 */
export function folderTree(doc: MuPDF.PDFDocument): { rootId: number; rootObject: MuPDF.PDFObject | null; folders: Folder[] } {
  const top = root(doc).get("Collection", "Folders");
  const folders: Folder[] = [];
  if (!top.isDictionary()) return { rootId: 0, rootObject: null, folders };
  const rootId = top.get("ID").isNumber() ? top.get("ID").asNumber() : 0;
  const ids = new Set([rootId]);
  const walk = (first: MuPDF.PDFObject, parent: number | null, depth: number) => {
    if (depth > MAX_DEPTH) return;
    for (let node = first; node.isDictionary(); node = node.get("Next")) {
      const id = node.get("ID");
      // A folder seen already means the chain goes round.
      if (!id.isNumber() || ids.has(id.asNumber())) return;
      ids.add(id.asNumber());
      folders.push({
        id: id.asNumber(),
        name: textOf(node.get("Name")),
        parent,
        description: textOf(node.get("Desc")),
        created: isoDate(textOf(node.get("CreationDate"))),
        modified: isoDate(textOf(node.get("ModDate"))),
        object: node,
      });
      walk(node.get("Child"), id.asNumber(), depth + 1);
    }
  };
  walk(top.get("Child"), null, 0);
  return { rootId, rootObject: top, folders };
}

/** A key taken apart into the folder it names and what follows. */
export function splitKey(key: string): { folder: number | null; rest: string } {
  const m = /^<(\d{1,15})>([\s\S]*)$/.exec(key);
  return m ? { folder: Number(m[1]), rest: m[2] } : { folder: null, rest: key };
}

/** The folder an entry is in: null for the top, which is also where a key naming no known folder goes. */
export function folderOf(key: string, known: ReadonlySet<number>): number | null {
  const { folder } = splitKey(key);
  return folder !== null && known.has(folder) ? folder : null;
}

export function fileName(entry: Entry): string {
  return textOf(entry.spec.get("UF")) || textOf(entry.spec.get("F")) || splitKey(entry.key).rest || "file";
}

// ---- The collection -------------------------------------------------------------

export function schema(doc: MuPDF.PDFDocument): PortfolioField[] {
  const dictionary = root(doc).get("Collection", "Schema");
  if (!dictionary.isDictionary()) return USUAL_FIELDS.map((f) => ({ ...f }));
  const fields: (PortfolioField & { order: number; at: number })[] = [];
  dictionary.forEach((field, key) => {
    if (key === "Type" || !field.isDictionary()) return;
    const subtype = field.get("Subtype");
    const kind = subtype.isName() ? KINDS.get(subtype.asName()) : undefined;
    if (!kind) return;
    const order = field.get("O");
    const [visible, editable] = [field.get("V"), field.get("E")];
    fields.push({
      key: String(key),
      name: textOf(field.get("N")) || String(key),
      kind,
      visible: visible.isBoolean() ? visible.asBoolean() : true,
      editable: editable.isBoolean() ? editable.asBoolean() : false,
      order: order.isNumber() ? order.asNumber() : Infinity,
      at: fields.length,
    });
  });
  // Two fields with no O both come to NaN when compared, and keep their places.
  fields.sort((a, b) => a.order - b.order || a.at - b.at);
  return fields.map(({ order: _order, at: _at, ...field }) => field);
}

function sortOf(doc: MuPDF.PDFDocument): PortfolioSort[] {
  const sort = root(doc).get("Collection", "Sort");
  if (!sort.isDictionary()) return [];
  const list = (obj: MuPDF.PDFObject) => (obj.isArray() ? Array.from({ length: obj.length }, (_, i) => obj.get(i)) : [obj]);
  const ascending = list(sort.get("A"));
  return list(sort.get("S")).flatMap((key, i) => (key.isName() ? [{ key: key.asName(), ascending: ascending[i]?.isBoolean() ? ascending[i].asBoolean() : true }] : []));
}

function viewOf(doc: MuPDF.PDFDocument): PortfolioView {
  const view = root(doc).get("Collection", "View");
  const name = view.isName() ? view.asName() : "D";
  // Anything newer, such as a navigator of the maker's own, is shown as details.
  return name === "T" ? "tiles" : name === "H" ? "hidden" : "details";
}

/** A file's values for the columns that have their own. */
function valuesOf(spec: MuPDF.PDFObject, fields: PortfolioField[]): Record<string, PortfolioValue> {
  const values: Record<string, PortfolioValue> = {};
  const item = spec.get("CI");
  if (!item.isDictionary()) return values;
  for (const { key, kind } of fields) {
    if (!ownValues(kind)) continue;
    let data = item.get(key);
    let prefix = "";
    if (data.isDictionary()) {
      prefix = textOf(data.get("P"));
      data = data.get("D");
    }
    let value: string | number | null = null;
    if (kind === "number") value = data.isNumber() ? data.asNumber() : null;
    else if (data.isString()) value = kind === "date" ? isoDate(data.asString()) : data.asString();
    if (value !== null) values[key] = prefix ? { value, prefix } : { value };
  }
  return values;
}

function fileOf(entry: Entry, fields: PortfolioField[], known: ReadonlySet<number>): PortfolioFile | null {
  const stream = streamOf(entry.spec);
  if (!stream) return null;
  const params = stream.get("Params");
  const number = (obj: MuPDF.PDFObject) => (obj.isNumber() && obj.asNumber() >= 0 ? obj.asNumber() : null);
  const date = (key: string) => (params.isDictionary() ? isoDate(textOf(params.get(key))) : null);
  const subtype = stream.get("Subtype");
  return {
    id: entry.id,
    name: fileName(entry),
    folder: folderOf(entry.key, known),
    description: textOf(entry.spec.get("Desc")),
    size: params.isDictionary() ? number(params.get("Size")) : null,
    compressedSize: number(stream.get("Length")),
    created: date("CreationDate"),
    modified: date("ModDate"),
    mimeType: subtype.isName() ? subtype.asName() || null : null,
    values: valuesOf(entry.spec, fields),
    hasThumbnail: entry.spec.get("Thumb").isStream(),
  };
}

export function readPortfolio(doc: MuPDF.PDFDocument): PortfolioInfo {
  const collection = root(doc).get("Collection");
  const fields = schema(doc);
  const tree = folderTree(doc);
  const known = new Set(tree.folders.map((f) => f.id));
  const files: PortfolioFile[] = [];
  let initial: string | null = null;
  const first = collection.isDictionary() ? textOf(collection.get("D")) : "";
  for (const entry of entries(doc)) {
    try {
      const file = fileOf(entry, fields, known);
      if (!file) continue;
      files.push(file);
      if (first && initial === null && entry.key === first) initial = entry.id;
    } catch {
      // A damaged entry is left out; the others are still listed.
    }
  }
  return {
    isPortfolio: collection.isDictionary(),
    schema: fields,
    sort: sortOf(doc),
    view: viewOf(doc),
    initial,
    folders: tree.folders.map(({ object: _object, ...folder }) => folder),
    files,
  };
}
