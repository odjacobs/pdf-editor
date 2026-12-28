/// Engine-side code for the attachments and layers panels. Plain functions
/// over an open PDF document; results are plain data that can cross a worker.
import type * as MuPDF from "mupdf";

/** A file carried inside the document. */
export interface AttachmentInfo {
  /**
   * Give this to attachmentBytes. For a file in the document's attachment
   * list it is made from the file's key there, so it survives saving; for one
   * pinned to a page it is the annotation's object number, so list again
   * after a save.
   */
  id: string;
  name: string;
  /** Empty when the file has none. */
  description: string;
  /** In bytes, as the document states it; null when it does not say. */
  size: number | null;
  /** ISO 8601, or null when missing or unreadable. */
  modified: string | null;
  mimeType: string | null;
  /** Zero-based page of a file-attachment annotation; null for a document-level file. */
  page: number | null;
}

/** A layer (optional content group), in the order a layers panel shows it. */
export interface LayerInfo {
  /** For setLayerVisible: the object number of the layer's group, so it holds until a save renumbers objects. */
  id: number;
  name: string;
  visible: boolean;
  /** The document asks that the user not be able to switch it. */
  locked: boolean;
  /** How far to indent it: 0 for a top-level layer. */
  depth: number;
  /** The heading it sits under, when the document names one; headings are not layers themselves. */
  group: string | null;
}

/** Far deeper than any real tree; stops a damaged file that nests without end. */
const MAX_DEPTH = 64;

const textOf = (obj: MuPDF.PDFObject): string => (obj.isString() ? obj.asString() : "");

/** A PDF date, such as D:20240131120000+01'00', as ISO 8601. */
function isoDate(text: string): string | null {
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

/** The stream holding a file specification's contents, or null if it embeds none. */
function embeddedStream(spec: MuPDF.PDFObject): MuPDF.PDFObject | null {
  if (!spec.isDictionary()) return null;
  const files = spec.get("EF");
  if (!files.isDictionary()) return null;
  for (const key of ["UF", "F", "Unix", "Mac", "DOS"]) {
    const stream = files.get(key);
    if (stream.isStream()) return stream;
  }
  return null;
}

interface Found {
  info: AttachmentInfo;
  stream: MuPDF.PDFObject;
}

function describe(
  id: string,
  spec: MuPDF.PDFObject,
  fallbackName: string,
  fallbackDescription: string,
  page: number | null,
): Found | null {
  const stream = embeddedStream(spec);
  if (!stream) return null;
  const params = stream.get("Params");
  const size = params.isDictionary() ? params.get("Size") : null;
  const subtype = stream.get("Subtype");
  return {
    stream,
    info: {
      id,
      name: textOf(spec.get("UF")) || textOf(spec.get("F")) || fallbackName,
      description: textOf(spec.get("Desc")) || fallbackDescription,
      size: size?.isNumber() && size.asNumber() >= 0 ? size.asNumber() : null,
      modified: params.isDictionary() ? isoDate(textOf(params.get("ModDate"))) : null,
      mimeType: subtype.isName() ? subtype.asName() || null : null,
      page,
    },
  };
}

/** The document-level files, from the EmbeddedFiles name tree. */
function namedFiles(doc: MuPDF.PDFDocument): Found[] {
  const found: Found[] = [];
  const seenNodes = new Set<number>();
  const seenKeys = new Map<string, number>();
  function walk(node: MuPDF.PDFObject, depth: number) {
    try {
      if (depth > MAX_DEPTH || !node.isDictionary()) return;
      if (node.isIndirect()) {
        if (seenNodes.has(node.asIndirect())) return;
        seenNodes.add(node.asIndirect());
      }
      const names = node.get("Names");
      if (names.isArray()) {
        for (let i = 0; i + 1 < names.length; i += 2) {
          try {
            const key = textOf(names.get(i));
            const nth = seenKeys.get(key) ?? 0;
            seenKeys.set(key, nth + 1);
            const file = describe(`file:${nth}:${key}`, names.get(i + 1), key, "", null);
            if (file) found.push(file);
          } catch {
            // A damaged entry is left out; the others are still listed.
          }
        }
      }
      const kids = node.get("Kids");
      if (kids.isArray()) for (let i = 0; i < kids.length; i++) walk(kids.get(i), depth + 1);
    } catch {
      // Likewise a damaged branch.
    }
  }
  walk(doc.getTrailer().get("Root", "Names", "EmbeddedFiles"), 0);
  return found;
}

/** The file of one file-attachment annotation, or null if the object is not one. */
function annotationFile(annot: MuPDF.PDFObject, page: number | null): Found | null {
  if (!annot.isIndirect() || !annot.isDictionary()) return null;
  const subtype = annot.get("Subtype");
  if (!subtype.isName() || subtype.asName() !== "FileAttachment") return null;
  const num = annot.asIndirect();
  return describe(`annot:${num}`, annot.get("FS"), "attachment", textOf(annot.get("Contents")), page);
}

/**
 * Every file embedded in the document: those in its attachment list, then
 * those pinned to pages. Entries that embed nothing (a mere reference to an
 * outside file) or are damaged are left out. Pages are not loaded.
 */
export function attachments(doc: MuPDF.PDFDocument): AttachmentInfo[] {
  const list = namedFiles(doc).map((f) => f.info);
  const pages = doc.countPages();
  for (let page = 0; page < pages; page++) {
    try {
      const annots = doc.findPage(page).get("Annots");
      if (!annots.isArray()) continue;
      for (let i = 0; i < annots.length; i++) {
        try {
          const file = annotationFile(annots.get(i), page);
          if (file) list.push(file.info);
        } catch {
          // Skip a damaged annotation.
        }
      }
    } catch {
      // Skip a damaged page.
    }
  }
  return list;
}

/** The contents of a file listed by attachments, as a copy the caller owns. */
export function attachmentBytes(doc: MuPDF.PDFDocument, id: string): Uint8Array {
  const annot = /^annot:(\d+)$/.exec(id);
  const found = annot
    ? annotationFile(doc.newIndirect(Number(annot[1])), null)
    : namedFiles(doc).find((f) => f.info.id === id);
  if (!found) throw new Error("The program cannot find the attachment");
  const buffer = found.stream.readStream();
  try {
    return buffer.asUint8Array().slice();
  } finally {
    buffer.destroy();
  }
}

/** The entries of an array object; none if it is something else. */
const items = (array: MuPDF.PDFObject): MuPDF.PDFObject[] =>
  array.isArray() ? Array.from({ length: array.length }, (_, i) => array.get(i)) : [];

/** The entries of the default configuration's array called `key`. */
const configArray = (doc: MuPDF.PDFDocument, key: string) =>
  items(doc.getTrailer().get("Root", "OCProperties", "D", key));

/**
 * MuPDF's own number for each layer, by the object number of its group. MuPDF
 * numbers layers from the highest object number down, not in the order of the
 * OCGs array. That is not documented, so the result is checked against the
 * names MuPDF reports: switching the wrong layer would be worse than failing.
 */
function mupdfLayers(doc: MuPDF.PDFDocument): Map<number, number> {
  const groups = items(doc.getTrailer().get("Root", "OCProperties", "OCGs"));
  groups.sort((a, b) => b.asIndirect() - a.asIndirect());
  const numbers = new Map<number, number>();
  const count = doc.countLayers();
  for (let i = 0; i < count; i++) {
    const group = groups[i];
    if (!group?.isIndirect() || !group.isDictionary()) continue;
    const name = textOf(group.get("Name"));
    if (name && doc.getLayerName(i) !== name) throw new Error("The program cannot identify each layer of this document");
    numbers.set(group.asIndirect(), i);
  }
  return numbers;
}

/**
 * The document's layers, in the order and nesting of its default
 * configuration's Order array. As the PDF standard says, layers left out of
 * that array are not listed; without a usable array, all are, in file order.
 */
export function layers(doc: MuPDF.PDFDocument): LayerInfo[] {
  if (!doc.countLayers()) return [];
  const numbers = mupdfLayers(doc);
  const locked = new Set(configArray(doc, "Locked").map((g) => g.asIndirect()));
  const list: LayerInfo[] = [];
  const listed = new Set<number>();

  function add(id: number, depth: number, group: string | null) {
    const index = numbers.get(id);
    if (index === undefined || listed.has(id)) return;
    listed.add(id);
    list.push({
      id,
      name: doc.getLayerName(index) || `Layer ${list.length + 1}`,
      visible: doc.isLayerVisible(index),
      locked: locked.has(id),
      depth,
      group,
    });
  }

  // A nested array holds the children of the layer before it, or, when it
  // starts with a string, the layers under that heading.
  function walk(entries: MuPDF.PDFObject[], depth: number, group: string | null) {
    if (depth > MAX_DEPTH) return;
    for (const entry of entries) {
      if (entry.isArray()) {
        const inner = items(entry);
        const heading = inner[0]?.isString() ? inner.shift()!.asString() : null;
        walk(inner, depth + 1, heading ?? group);
      } else {
        add(entry.asIndirect(), depth, group);
      }
    }
  }
  walk(configArray(doc, "Order"), 0, null);
  if (!list.length) {
    for (const group of items(doc.getTrailer().get("Root", "OCProperties", "OCGs"))) add(group.asIndirect(), 0, null);
  }
  return list;
}

/**
 * Show or hide a layer and return the layers as they then stand (showing one
 * of a set of alternatives hides the rest). This is view state held by the
 * open document: nothing is written to the file, the document does not count
 * as changed, and opening it again starts from its own defaults.
 *
 * Pages draw the new state the next time they are interpreted. A DisplayList
 * made earlier still draws the old state, so discard cached lists (and any
 * text extracted from them).
 */
export function setLayerVisible(doc: MuPDF.PDFDocument, id: number, visible: boolean): LayerInfo[] {
  const numbers = mupdfLayers(doc);
  const index = numbers.get(id);
  if (index === undefined) throw new Error("The layer does not exist");
  if (configArray(doc, "Locked").some((g) => g.asIndirect() === id)) throw new Error("This layer is locked");
  if (visible) {
    for (const set of configArray(doc, "RBGroups")) {
      const members = items(set).map((g) => g.asIndirect());
      if (!members.includes(id)) continue;
      for (const member of members) {
        const other = numbers.get(member);
        if (other !== undefined && member !== id) doc.setLayerVisible(other, false);
      }
    }
  }
  doc.setLayerVisible(index, visible);
  return layers(doc);
}
