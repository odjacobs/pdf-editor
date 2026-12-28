/// Exchanging comments and form data with other PDF programs, as XFDF (ISO
/// 19444-1) and FDF. Everything here reads and writes the annotation
/// dictionaries themselves, so coordinates are PDF user space throughout
/// (origin bottom-left, y up), as both formats expect.
///
/// The functions change the open document directly; making an import one undo
/// step is the caller's business.
import type * as MuPDF from "mupdf";

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;

export interface ImportResult {
  added: number;
  fieldsSet: number;
  /** What was left out, and why. */
  skipped: string[];
}

/** Larger XFDF than this (in characters) is refused unread. */
const MAX_XML = 40 * 1024 * 1024;
const MAX_FDF = 256 * 1024 * 1024;
const MAX_DEPTH = 100;
const MAX_NODES = 300_000;
/** Stamp pictures and attached files put into one XFDF file, in bytes, so that the file stays readable here. */
const EMBED_BUDGET = 12 * 1024 * 1024;

/** PDF annotation subtypes exchanged, and the XFDF element for each. */
const KINDS: Record<string, string> = {
  Text: "text",
  Highlight: "highlight",
  Underline: "underline",
  StrikeOut: "strikeout",
  Squiggly: "squiggly",
  FreeText: "freetext",
  Line: "line",
  Square: "square",
  Circle: "circle",
  Polygon: "polygon",
  PolyLine: "polyline",
  Ink: "ink",
  Caret: "caret",
  Stamp: "stamp",
  FileAttachment: "fileattachment",
  Redact: "redact",
};
const SUBTYPES: Record<string, string> = Object.fromEntries(Object.entries(KINDS).map(([pdf, xml]) => [xml, pdf]));
const QUAD_KINDS = ["Highlight", "Underline", "StrikeOut", "Squiggly"];
const FRINGE_KINDS = ["Square", "Circle", "Caret", "FreeText"];
/** The bits of /F, in order. */
const FLAGS = ["invisible", "hidden", "print", "nozoom", "norotate", "noview", "readonly", "locked", "togglenoview", "lockedcontents"];

// ---------------------------------------------------------------------------
// A small, strict XML parser
// ---------------------------------------------------------------------------

interface XmlElement {
  name: string;
  attrs: Map<string, string>;
  children: (XmlElement | string)[];
}

const NAME = /[A-Za-z_:\u{80}-\u{10FFFF}][-A-Za-z0-9._:\u{80}-\u{10FFFF}]*/uy;
const SPACE = /[ \t\r\n]*/y;
const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

/** Replace the five predefined entities and numeric references; anything else is an error. */
function decodeText(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:([^&;]{1,10});)?/g, (_, ref: string = "") => {
    let value: string | undefined = Object.hasOwn(ENTITIES, ref) ? ENTITIES[ref] : undefined;
    const numeric = /^#(?:x([0-9a-fA-F]+)|([0-9]+))$/.exec(ref);
    if (numeric) {
      const code = numeric[1] ? parseInt(numeric[1], 16) : parseInt(numeric[2], 10);
      if (code > 0 && code <= 0x10ffff) value = String.fromCodePoint(code);
    }
    if (value === undefined) throw new Error("The XML is not correct: an entity reference is unknown or damaged");
    return value;
  });
}

/**
 * Parse a whole document into its root element. DOCTYPE and entity
 * declarations are refused, so nothing outside the text is ever read and
 * nothing is ever expanded.
 */
function parseXml(input: string): XmlElement {
  if (input.length > MAX_XML) throw new Error("The XML is too large");
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  let at = 0;
  let nodes = 0;
  let root: XmlElement | null = null;
  const open: XmlElement[] = [];
  const fail = (what: string): never => {
    throw new Error("The XML is not correct: " + what);
  };
  const match = (pattern: RegExp): string => {
    pattern.lastIndex = at;
    const found = pattern.exec(text)?.[0] ?? "";
    at += found.length;
    return found;
  };
  const past = (mark: string, from: number): number => {
    const end = text.indexOf(mark, from);
    if (end < 0) fail("the data stops too soon");
    return end;
  };
  const addText = (value: string) => {
    const parent = open[open.length - 1];
    if (parent) {
      if (++nodes > MAX_NODES) fail("too many nodes");
      parent.children.push(value);
    } else if (value.trim()) fail("text outside the root element");
  };

  while (at < text.length) {
    if (text[at] !== "<") {
      let end = text.indexOf("<", at);
      if (end < 0) end = text.length;
      addText(decodeText(text.slice(at, end)));
      at = end;
    } else if (text.startsWith("<!--", at)) {
      at = past("-->", at + 4) + 3;
    } else if (text.startsWith("<![CDATA[", at)) {
      const end = past("]]>", at + 9);
      addText(text.slice(at + 9, end));
      at = end + 3;
    } else if (text.startsWith("<!", at)) {
      fail("the program does not accept DOCTYPE or entity declarations");
    } else if (text.startsWith("<?", at)) {
      at = past("?>", at + 2) + 2;
    } else if (text[at + 1] === "/") {
      at += 2;
      const name = match(NAME);
      match(SPACE);
      if (text[at++] !== ">" || open.pop()?.name !== name) fail("an end tag does not agree with its start tag");
    } else {
      at++;
      const name = match(NAME);
      if (!name) fail("incorrect element name");
      const element: XmlElement = { name, attrs: new Map(), children: [] };
      if (++nodes > MAX_NODES) fail("too many nodes");
      let empty = false;
      for (;;) {
        const gap = match(SPACE);
        if (text[at] === ">") {
          at++;
          break;
        }
        if (text.startsWith("/>", at)) {
          at += 2;
          empty = true;
          break;
        }
        const key = match(NAME);
        if (!gap || !key) fail("incorrect attribute");
        match(SPACE);
        if (text[at++] !== "=") fail("attribute without a value");
        match(SPACE);
        const quote = text[at++];
        if (quote !== '"' && quote !== "'") fail("attribute value without quotation marks");
        const end = past(quote, at);
        const raw = text.slice(at, end);
        if (raw.includes("<") || element.attrs.has(key)) fail("incorrect attribute");
        element.attrs.set(key, decodeText(raw.replace(/[\t\r\n]/g, " ")));
        at = end + 1;
      }
      const parent = open[open.length - 1];
      if (parent) parent.children.push(element);
      else if (root) fail("more than one root element");
      else root = element;
      if (!empty) {
        if (open.push(element) > MAX_DEPTH) fail("too many levels of elements");
      }
    }
  }
  if (open.length) fail("element without an end tag");
  return root ?? fail("no root element");
}

const localName = (name: string) => name.slice(name.indexOf(":") + 1);
const elements = (node: XmlElement) => node.children.filter((c): c is XmlElement => typeof c !== "string");
const child = (node: XmlElement, name: string) => elements(node).find((c) => localName(c.name) === name);
const textOf = (node: XmlElement): string => node.children.map((c) => (typeof c === "string" ? c : textOf(c))).join("");

/** Escape for element text or an attribute; characters XML cannot carry are dropped. */
function escapeXml(value: string, attribute = false): string {
  const clean = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\u{FFFE}\u{FFFF}]/gu, "");
  const out = clean.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r/g, "&#13;");
  return attribute ? out.replace(/"/g, "&quot;").replace(/\n/g, "&#10;").replace(/\t/g, "&#9;") : out;
}

function tag(name: string, attrs: [string, string | undefined][], body?: string): string {
  const list = attrs.map(([k, v]) => (v === undefined ? "" : " " + k + '="' + escapeXml(v, true) + '"')).join("");
  return body === undefined ? "<" + name + list + "/>" : "<" + name + list + ">" + body + "</" + name + ">";
}

function serializeXml(node: XmlElement | string): string {
  if (typeof node === "string") return escapeXml(node);
  return tag(node.name, [...node.attrs], node.children.length ? node.children.map(serializeXml).join("") : undefined);
}

// ---------------------------------------------------------------------------
// PDF objects
// ---------------------------------------------------------------------------

const str = (o: Obj): string | undefined => (o.isString() ? o.asString() : o.isName() ? o.asName() : undefined);
const num = (o: Obj): number | undefined => (o.isNumber() ? o.asNumber() : undefined);
const items = (o: Obj): Obj[] => (o.isArray() ? Array.from({ length: o.length }, (_, i) => o.get(i)) : []);
const numbers = (o: Obj): number[] => items(o).map((v) => (v.isNumber() ? v.asNumber() : 0));
const objectNumber = (o: Obj) => (o.isIndirect() ? o.asIndirect() : 0);
const fmt = (n: number) => String(Math.round(n * 1e6) / 1e6 || 0);
const list = (values: number[]) => values.map(fmt).join(",");

function array(d: Doc, values: (number | Obj)[]): Obj {
  const out = d.newArray();
  for (const v of values) out.push(typeof v === "number" ? d.newReal(v) : v);
  return out;
}

/** A colour array as #RRGGBB; nothing for no colour. */
function hexColor(o: Obj): string | undefined {
  const c = numbers(o);
  let rgb: number[];
  if (c.length === 3) rgb = c;
  else if (c.length === 1) rgb = [c[0], c[0], c[0]];
  else if (c.length === 4) rgb = [0, 1, 2].map((i) => (1 - c[i]) * (1 - c[3]));
  else return undefined;
  const hex = rgb.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, "0"));
  return "#" + hex.join("").toUpperCase();
}

function parseColor(value: string | undefined): number[] | undefined {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value?.trim() ?? "");
  return m ? [1, 2, 3].map((i) => parseInt(m[i], 16) / 255) : undefined;
}

/** Numbers separated by commas or semicolons; nothing if any of them is not one. */
function parseNumbers(value: string | undefined): number[] | undefined {
  if (!value?.trim()) return undefined;
  const parts = value.split(/[,;]/).filter((p) => p.trim());
  const out = parts.map(Number);
  return out.every((n) => Number.isFinite(n) && Math.abs(n) < 1e7) ? out : undefined;
}

const pairs = (values: number[]) => {
  const out: string[] = [];
  for (let i = 0; i + 1 < values.length; i += 2) out.push(fmt(values[i]) + "," + fmt(values[i + 1]));
  return out.join(";");
};

function toHex(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i++) parts.push(bytes[i].toString(16).padStart(2, "0"));
  return parts.join("").toUpperCase();
}

function fromHex(text: string): Uint8Array {
  const clean = text.replace(/\s+/g, "");
  if (clean.length % 2 || /[^0-9a-f]/i.test(clean)) throw new Error("incorrect hexadecimal data");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function streamBytes(o: Obj, raw: boolean): Uint8Array {
  const buffer = raw ? o.readRawStream() : o.readStream();
  const bytes = buffer.asUint8Array().slice();
  buffer.destroy();
  return bytes;
}

/** An annotation's /NM, if there is a dictionary there to have one. */
const nameOf = (o: Obj) => (o.isDictionary() ? str(o.get("NM")) : undefined);

/** The dictionary's entries. */
function entries(o: Obj): [string, Obj][] {
  const out: [string, Obj][] = [];
  o.forEach((value, key) => out.push([String(key), value]));
  return out;
}

interface Found {
  page: number;
  /** The entry in the page's /Annots array, a reference when the annotation is its own object. */
  ref: Obj;
  subtype: string;
  name: string;
}

/** Every annotation of an exchanged kind, in page order. One without a name is given one that depends only on where it is. */
function markupAnnotations(d: Doc): Found[] {
  const out: Found[] = [];
  const count = d.countPages();
  for (let page = 0; page < count; page++) {
    items(d.findPage(page).get("Annots")).forEach((ref, i) => {
      if (!ref.isDictionary()) return;
      const subtype = str(ref.get("Subtype")) ?? "";
      if (!Object.hasOwn(KINDS, subtype)) return;
      const number = objectNumber(ref);
      const name = str(ref.get("NM")) || (number ? "pe-obj-" + number : "pe-page-" + page + "-" + i);
      out.push({ page, ref, subtype, name });
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Form fields
// ---------------------------------------------------------------------------

interface Field {
  /** The full name, parts joined by dots. */
  name: string;
  node: Obj;
  widgets: Obj[];
  type: string;
  flags: number;
}

const PUSHBUTTON = 1 << 16;
const EDITABLE_COMBO = 1 << 18;

export function formFields(d: Doc): Field[] {
  const out: Field[] = [];
  const seen = new Set<number>();
  const walk = (node: Obj, prefix: string, depth: number) => {
    const number = objectNumber(node);
    if (depth > 32 || !node.isDictionary() || (number && seen.has(number))) return;
    seen.add(number);
    const part = str(node.get("T"));
    const name = part === undefined ? prefix : prefix ? prefix + "." + part : part;
    const kids = items(node.get("Kids"));
    const named = kids.filter((k) => !k.get("T").isNull());
    if (named.length) {
      for (const kid of named) walk(kid, name, depth + 1);
      return;
    }
    const type = str(node.getInheritable("FT")) ?? "";
    const flags = num(node.getInheritable("Ff")) ?? 0;
    if (name && type) out.push({ name, node, widgets: kids.length ? kids : [node], type, flags });
  };
  for (const node of items(d.getTrailer().get("Root", "AcroForm", "Fields"))) walk(node, "", 0);
  return out;
}

/** The choices of a button or choice field: the values that are stored, as opposed to shown. */
const exportOptions = (field: Field) =>
  items(field.node.getInheritable("Opt")).map((o) => (o.isArray() ? str(o.get(0)) : str(o)) ?? "");

/** The fields that carry data, with their values. Signatures and push buttons carry none. */
export function fieldValues(d: Doc): { name: string; type: string; values: string[] }[] {
  return formFields(d)
    .filter((f) => f.type !== "Sig" && !(f.type === "Btn" && f.flags & PUSHBUTTON))
    .map((field) => {
      const value = field.node.getInheritable("V");
      let values: string[];
      if (value.isArray()) values = items(value).map((v) => str(v) ?? "");
      else if (value.isStream()) values = [new TextDecoder().decode(streamBytes(value, false))];
      else values = [str(value) ?? (field.type === "Btn" ? "Off" : "")];
      if (field.type === "Btn" && /^\d+$/.test(values[0])) {
        values = [exportOptions(field)[Number(values[0])] ?? values[0]];
      }
      return { name: field.name, type: field.type, values };
    });
}

/** The names of the states a button widget can be drawn in, other than Off. */
function onStates(widget: Obj): string[] {
  const normal = widget.get("AP", "N");
  return normal.isDictionary() && !normal.isStream() ? entries(normal).map(([k]) => k).filter((k) => k !== "Off") : [];
}

export function setFields(d: Doc, wanted: { name: string; values: string[] }[], skipped: string[]): number {
  if (!wanted.length) return 0;
  const fields = new Map<string, Field[]>();
  for (const field of formFields(d)) fields.set(field.name, [...(fields.get(field.name) ?? []), field]);
  /** Widgets whose look has to be drawn again, by object number. */
  const redraw = new Set<number>();
  let set = 0;

  for (const { name, values } of wanted) {
    const skip = (why: string) => skipped.push("Field " + JSON.stringify(name) + ": " + why);
    const found = fields.get(name);
    if (!found) {
      skip("the form has no field with this name");
      continue;
    }
    let changed = false;
    for (const field of found) {
      const value = values[0] ?? "";
      if (field.type === "Sig" || (field.type === "Btn" && field.flags & PUSHBUTTON)) {
        skip("this kind of field has no data");
      } else if (field.type === "Btn") {
        const options = exportOptions(field);
        const index = options.indexOf(value);
        const state = value === "Off" || value === "" ? "Off" : index >= 0 ? (onStates(field.widgets[index] ?? field.node)[0] ?? value) : value;
        if (state !== "Off" && !field.widgets.some((w) => onStates(w).includes(state))) {
          skip("the field has no choice " + JSON.stringify(value));
          continue;
        }
        field.node.put("V", d.newName(state));
        for (const widget of field.widgets) widget.put("AS", d.newName(onStates(widget).includes(state) ? state : "Off"));
        changed = true;
      } else {
        if (field.type === "Ch") {
          const options = exportOptions(field);
          const unknown = values.find((v) => v !== "" && !options.includes(v));
          if (unknown !== undefined && !(field.flags & EDITABLE_COMBO)) {
            skip("the field has no choice " + JSON.stringify(unknown));
            continue;
          }
          const indices = values.map((v) => options.indexOf(v)).filter((i) => i >= 0).sort((a, b) => a - b);
          field.node.delete("I");
          if (indices.length) field.node.put("I", array(d, indices.map((i) => d.newInteger(i))));
        }
        if (field.type === "Ch" && values.length > 1) field.node.put("V", array(d, values.map((v) => d.newString(v))));
        else field.node.put("V", d.newString(value));
        field.node.delete("RV");
        for (const widget of field.widgets) redraw.add(objectNumber(widget));
        changed = true;
      }
    }
    if (changed) set++;
  }

  const count = redraw.size ? d.countPages() : 0;
  for (let i = 0; i < count; i++) {
    if (!items(d.findPage(i).get("Annots")).some((a) => redraw.has(objectNumber(a)))) continue;
    const page = d.loadPage(i);
    for (const widget of page.getWidgets()) {
      if (redraw.has(objectNumber(widget.getObject()))) {
        // Setting the flags it already has marks the widget to be drawn again.
        widget.setFlags(widget.getFlags());
        widget.update();
      }
      widget.destroy();
    }
    page.destroy();
  }
  return set;
}

// ---------------------------------------------------------------------------
// Putting annotations into a document
// ---------------------------------------------------------------------------

interface Incoming {
  page: number;
  /** A reference to the new annotation object, complete apart from its place in the document. */
  ref: Obj;
  name: string;
  replyTo?: string;
  popup?: Obj;
}

/** Remove the objects with these numbers from a page's /Annots. */
function unlist(d: Doc, page: number, remove: Set<number>) {
  const annots = d.findPage(page).get("Annots");
  for (let i = annots.length - 1; i >= 0; i--) {
    if (remove.has(objectNumber(annots.get(i)))) annots.delete(i);
  }
}

/**
 * Add new annotations to their pages, replacing any of the same name, join
 * replies to what they reply to, and draw those that came without a picture.
 */
function place(d: Doc, incoming: Incoming[], skipped: string[]): number {
  if (!incoming.length) return 0;
  const byName = new Map<string, { page: number; ref: Obj }>();
  for (const found of markupAnnotations(d)) byName.set(found.name, found);
  /** Object numbers of replaced annotations, and what took their place. */
  const replaced = new Map<number, Obj>();
  const added = new Set<Incoming>();

  for (const item of incoming) {
    const pageObj = d.findPage(item.page);
    const old = item.name ? byName.get(item.name) : undefined;
    if (old && objectNumber(old.ref)) {
      const number = objectNumber(old.ref);
      replaced.set(number, item.ref);
      unlist(d, old.page, new Set([number, objectNumber(old.ref.get("Popup")) || -1]));
      for (const earlier of added) if (objectNumber(earlier.ref) === number) added.delete(earlier);
    }
    if (!pageObj.get("Annots").isArray()) pageObj.put("Annots", d.newArray());
    const annots = pageObj.get("Annots");
    item.ref.put("P", pageObj);
    annots.push(item.ref);
    if (item.popup) {
      item.popup.put("P", pageObj);
      item.popup.put("Parent", item.ref);
      item.ref.put("Popup", item.popup);
      annots.push(item.popup);
    }
    if (item.name) byName.set(item.name, { page: item.page, ref: item.ref });
    added.add(item);
  }

  for (const item of added) {
    if (item.replyTo === undefined) continue;
    const parent = byName.get(item.replyTo);
    if (parent && objectNumber(parent.ref) && objectNumber(parent.ref) !== objectNumber(item.ref)) {
      item.ref.put("IRT", parent.ref);
    } else {
      item.ref.delete("RT");
      skipped.push("Reply link of " + JSON.stringify(item.name) + ": no comment has the name " + JSON.stringify(item.replyTo));
    }
  }
  // Replies already in the document follow their parent to its replacement.
  if (replaced.size) {
    for (const found of markupAnnotations(d)) {
      let target = replaced.get(objectNumber(found.ref.get("IRT")));
      // A replacement may itself have been replaced.
      for (let i = 0; target && i < replaced.size; i++) {
        const next = replaced.get(objectNumber(target));
        if (!next) break;
        target = next;
      }
      if (target) found.ref.put("IRT", target);
    }
  }

  const undrawn = new Map<number, Map<number, string>>();
  for (const item of added) {
    if (!item.ref.get("AP", "N").isNull()) continue;
    let onPage = undrawn.get(item.page);
    if (!onPage) undrawn.set(item.page, (onPage = new Map()));
    onPage.set(objectNumber(item.ref), item.name);
  }
  for (const [index, wanted] of undrawn) {
    const page = d.loadPage(index);
    for (const annot of page.getAnnotations()) {
      const name = wanted.get(objectNumber(annot.getObject()));
      if (name !== undefined) {
        try {
          annot.setFlags(annot.getFlags());
          annot.update();
        } catch (err) {
          skipped.push("The program cannot draw the image of " + JSON.stringify(name) + ": " + (err as Error).message);
        }
      }
      annot.destroy();
    }
    page.destroy();
  }
  return added.size;
}

// ---------------------------------------------------------------------------
// XFDF: writing
// ---------------------------------------------------------------------------

/** How much may still be embedded in the file being written. */
interface Budget {
  left: number;
}

/** A PDF object in the XML form Acrobat uses for appearances. */
function appearanceXml(o: Obj, key: string | undefined, budget: Budget, depth: number): string {
  if (depth > 24 || --budget.left < 0) throw new Error("too large");
  const KEY: [string, string | undefined] = ["KEY", key];
  if (o.isStream()) {
    const data = streamBytes(o, true);
    if ((budget.left -= data.length) < 0) throw new Error("too large");
    const body = entries(o)
      .filter(([k]) => k !== "Length")
      .map(([k, v]) => appearanceXml(v, k, budget, depth + 1))
      .join("");
    const length = tag("INT", [["KEY", "Length"], ["VAL", String(data.length)]]);
    return tag("STREAM", [KEY], body + length + tag("DATA", [["MODE", "RAW"], ["ENCODING", "HEX"]], toHex(data)));
  }
  if (o.isDictionary()) {
    // A link back to a page would drag the document in after it.
    if (str(o.get("Type")) === "Page") return tag("NULL", [KEY]);
    return tag("DICT", [KEY], entries(o).map(([k, v]) => appearanceXml(v, k, budget, depth + 1)).join(""));
  }
  if (o.isArray()) return tag("ARRAY", [KEY], items(o).map((v) => appearanceXml(v, undefined, budget, depth + 1)).join(""));
  if (o.isName()) return tag("NAME", [KEY, ["VAL", o.asName()]]);
  if (o.isString()) return tag("STRING", [KEY, ["ENCODING", "HEX"], ["VAL", toHex(o.asByteString())]]);
  if (o.isBoolean()) return tag("BOOL", [KEY, ["VAL", String(o.asBoolean())]]);
  if (o.isInteger()) return tag("INT", [KEY, ["VAL", String(o.asNumber())]]);
  if (o.isNumber()) return tag("FIXED", [KEY, ["VAL", fmt(o.asNumber())]]);
  return tag("NULL", [KEY]);
}

function base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) parts.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
  return btoa(parts.join(""));
}

/** Rich text as markup, if it is sound XML; otherwise it is left out and the plain text stands alone. */
function richXml(value: string | undefined): string {
  if (!value) return "";
  try {
    return tag("contents-richtext", [], serializeXml(parseXml(value)));
  } catch {
    return "";
  }
}

function annotationXml(found: Found, names: Map<number, string>, budget: Budget): string {
  const { ref, subtype, page } = found;
  const get = (key: string) => ref.get(key);
  const attrs: [string, string | undefined][] = [];
  const add = (name: string, value: string | undefined) => attrs.push([name, value]);
  let body = "";

  const rect = numbers(get("Rect"));
  add("page", String(page));
  if (rect.length === 4) add("rect", list([Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])]));
  add("name", found.name);
  add("color", hexColor(get("C")));
  const bits = num(get("F")) ?? 0;
  add("flags", FLAGS.filter((_, i) => bits & (1 << i)).join(",") || undefined);
  add("title", str(get("T")));
  add("subject", str(get("Subj")));
  add("date", str(get("M")));
  add("creationdate", str(get("CreationDate")));
  const opacity = num(get("CA"));
  add("opacity", opacity === undefined ? undefined : fmt(opacity));
  add("IT", str(get("IT")));

  const bs = get("BS");
  const border = numbers(get("Border"));
  add("width", bs.isDictionary() ? fmt(num(bs.get("W")) ?? 1) : border.length >= 3 ? fmt(border[2]) : undefined);
  const effect = get("BE");
  if (effect.isDictionary() && str(effect.get("S")) === "C") {
    add("style", "cloudy");
    add("intensity", fmt(num(effect.get("I")) ?? 0));
  } else if (bs.isDictionary()) {
    const styles: Record<string, string> = { D: "dash", B: "bevelled", I: "inset", U: "underline" };
    add("style", styles[str(bs.get("S")) ?? ""]);
    if (str(bs.get("S")) === "D") add("dashes", list(numbers(bs.get("D"))) || undefined);
  }

  const parent = get("IRT");
  if (!parent.isNull()) {
    add("inreplyto", names.get(objectNumber(parent)) ?? nameOf(parent));
    add("replyType", str(get("RT")) === "Group" ? "group" : "reply");
  }
  const turn = num(get("Rotate"));
  add("rotation", turn === undefined ? undefined : fmt(turn));
  if (FRINGE_KINDS.includes(subtype)) add("fringe", list(numbers(get("RD"))) || undefined);
  add("interior-color", hexColor(get("IC")));

  const endings = get("LE");
  if (endings.isArray()) {
    add("head", str(endings.get(0)));
    add("tail", str(endings.get(1)));
  } else add("head", str(endings));

  const contents = str(get("Contents"));
  if (contents !== undefined) body += tag("contents", [], escapeXml(contents));
  body += richXml(str(get("RC")));

  if (QUAD_KINDS.includes(subtype) || subtype === "Redact") add("coords", list(numbers(get("QuadPoints"))) || undefined);
  if (subtype === "Text" || subtype === "Stamp" || subtype === "FileAttachment") add("icon", str(get("Name")));
  if (subtype === "Text") {
    add("state", str(get("State")));
    add("statemodel", str(get("StateModel")));
    const open = get("Open");
    if (open.isBoolean()) add("open", open.asBoolean() ? "yes" : "no");
  }
  if (subtype === "FreeText") {
    add("justification", ["left", "centered", "right"][num(get("Q")) ?? -1]);
    add("callout", list(numbers(get("CL"))) || undefined);
    const da = str(get("DA"));
    if (da !== undefined) body += tag("defaultappearance", [], escapeXml(da));
    const ds = str(get("DS"));
    if (ds !== undefined) body += tag("defaultstyle", [], escapeXml(ds));
  }
  if (subtype === "Line") {
    const line = numbers(get("L"));
    if (line.length === 4) {
      add("start", list(line.slice(0, 2)));
      add("end", list(line.slice(2)));
    }
    for (const [key, name] of [["LL", "leaderLength"], ["LLE", "leaderExtend"], ["LLO", "leaderOffset"]]) {
      const value = num(get(key));
      add(name, value === undefined ? undefined : fmt(value));
    }
    const caption = get("Cap");
    if (caption.isBoolean()) add("caption", caption.asBoolean() ? "yes" : "no");
    add("caption-style", str(get("CP")));
    const offset = numbers(get("CO"));
    if (offset.length === 2) {
      add("caption-offset-h", fmt(offset[0]));
      add("caption-offset-v", fmt(offset[1]));
    }
  }
  if (subtype === "Polygon" || subtype === "PolyLine") body += tag("vertices", [], pairs(numbers(get("Vertices"))));
  if (subtype === "Ink") {
    body += tag("inklist", [], items(get("InkList")).map((s) => tag("gesture", [], pairs(numbers(s)))).join(""));
  }
  if (subtype === "Caret") add("symbol", str(get("Sy")) === "P" ? "paragraph" : undefined);
  if (subtype === "Redact") add("overlay-text", str(get("OverlayText")));
  if (subtype === "Stamp") {
    const normal = ref.get("AP", "N");
    if (normal.isStream()) {
      // Spend the budget only if the whole appearance fits in it.
      const trial = { left: budget.left };
      try {
        const xml = tag("DICT", [["KEY", "AP"]], appearanceXml(normal, "N", trial, 0));
        body += tag("appearance", [], base64(xml));
        budget.left = trial.left;
      } catch {
        body += "<!-- The appearance is not included because it is too large -->";
      }
    }
  }
  if (subtype === "FileAttachment") {
    const spec = get("FS");
    add("file", str(spec.isDictionary() ? (spec.get("UF").isNull() ? spec.get("F") : spec.get("UF")) : spec));
    if (spec.isDictionary()) {
      add("description", str(spec.get("Desc")));
      const embedded = spec.get("EF", "F");
      if (embedded.isStream()) {
        add("mimetype", str(embedded.get("Subtype")));
        const data = streamBytes(embedded, false);
        if (data.length <= budget.left) {
          budget.left -= data.length;
          body += tag("data", [["MODE", "filtered"], ["encoding", "hex"], ["length", String(data.length)]], toHex(data));
        } else body += "<!-- The file content is not included because it is too large -->";
      }
    }
  }

  const popup = get("Popup");
  const box = popup.isDictionary() ? numbers(popup.get("Rect")) : [];
  if (box.length === 4) {
    const popupBits = num(popup.get("F")) ?? 0;
    const open = popup.get("Open");
    body += tag("popup", [
      ["page", String(page)],
      ["rect", list(box)],
      ["flags", FLAGS.filter((_, i) => popupBits & (1 << i)).join(",") || undefined],
      ["open", open.isBoolean() && open.asBoolean() ? "yes" : "no"],
    ]);
  }
  return tag(KINDS[subtype], attrs, body);
}

interface FieldTree {
  values?: string[];
  type?: string;
  kids: Map<string, FieldTree>;
}

/** Fields arranged by the parts of their names, as both formats nest them. */
function fieldTree(d: Doc): FieldTree {
  const root: FieldTree = { kids: new Map() };
  for (const { name, type, values } of fieldValues(d)) {
    let node = root;
    for (const part of name.split(".")) {
      let next = node.kids.get(part);
      if (!next) node.kids.set(part, (next = { kids: new Map() }));
      node = next;
    }
    node.values = values;
    node.type = type;
  }
  return root;
}

/** Every markup annotation and form field value in the document, as XFDF. */
export function exportXfdf(doc: MuPDF.PDFDocument, options: { fileName?: string; fieldsOnly?: boolean } = {}): string {
  const found = options.fieldsOnly ? [] : markupAnnotations(doc);
  const names = new Map(found.map((f) => [objectNumber(f.ref), f.name]));
  const budget: Budget = { left: EMBED_BUDGET };
  const fields = (node: FieldTree): string =>
    [...node.kids]
      .map(([name, kid]) => {
        const values = (kid.values ?? []).map((v) => tag("value", [], escapeXml(v))).join("");
        return tag("field", [["name", name]], values + fields(kid));
      })
      .join("\n");
  const out = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve">',
  ];
  if (options.fileName) out.push(tag("f", [["href", options.fileName]]));
  const annots = found.map((f) => annotationXml(f, names, budget));
  if (annots.length) out.push("<annots>", ...annots, "</annots>");
  const tree = fields(fieldTree(doc));
  if (tree) out.push("<fields>", tree, "</fields>");
  out.push("</xfdf>", "");
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// XFDF: reading
// ---------------------------------------------------------------------------

/** Build PDF objects from Acrobat's XML form of an appearance. */
function appearanceObject(d: Doc, node: XmlElement, depth: number): Obj {
  if (depth > 24) throw new Error("the appearance has too many levels");
  const val = node.attrs.get("VAL") ?? "";
  const dictionary = () => {
    const out = d.newDictionary();
    for (const c of elements(node)) {
      const key = c.attrs.get("KEY");
      if (c.name !== "DATA" && key !== undefined && key !== "Length") out.put(key, appearanceObject(d, c, depth + 1));
    }
    return out;
  };
  switch (node.name.toUpperCase()) {
    case "DICT":
      return dictionary();
    case "STREAM": {
      const out = dictionary();
      const data = child(node, "DATA");
      if (!data) throw new Error("stream without data");
      const hex = data.attrs.get("ENCODING")?.toUpperCase() === "HEX";
      const bytes = hex ? fromHex(textOf(data)) : new TextEncoder().encode(textOf(data));
      // Filtered or plain-text data has already been decoded.
      if (hex && data.attrs.get("MODE")?.toUpperCase() !== "FILTERED") return d.addRawStream(bytes, out);
      out.delete("Filter");
      out.delete("DecodeParms");
      return d.addStream(bytes, out);
    }
    case "ARRAY":
      return array(d, elements(node).map((c) => appearanceObject(d, c, depth + 1)));
    case "NAME":
      return d.newName(val);
    case "STRING":
      return node.attrs.get("ENCODING")?.toUpperCase() === "HEX" ? d.newByteString(fromHex(val)) : d.newString(val);
    case "BOOL":
      return d.newBoolean(val === "true");
    case "INT":
    case "FIXED": {
      const n = Number(val);
      if (!Number.isFinite(n)) throw new Error("incorrect number in the appearance");
      return node.name.toUpperCase() === "INT" && Number.isInteger(n) ? d.newInteger(n) : d.newReal(n);
    }
    case "NULL":
      return d.newNull();
    default:
      throw new Error("unknown appearance element " + node.name);
  }
}

function parseAppearance(d: Doc, encoded: string): Obj {
  const binary = atob(encoded.replace(/\s+/g, ""));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const root = parseXml(new TextDecoder().decode(bytes));
  if (root.name.toUpperCase() !== "DICT" || root.attrs.get("KEY") !== "AP") throw new Error("not an appearance");
  const ap = appearanceObject(d, root, 0);
  if (!ap.get("N").isStream()) throw new Error("appearance without an image");
  return ap;
}

const flagBits = (value: string | undefined) =>
  (value ?? "").split(",").reduce((bits, flag) => {
    const i = FLAGS.indexOf(flag.trim().toLowerCase());
    return i < 0 ? bits : bits | (1 << i);
  }, 0);

const KNOWN_CHILDREN = ["contents", "contents-richtext", "popup", "defaultappearance", "defaultstyle", "vertices", "inklist", "appearance", "data"];

/** One annotation element as a new annotation, or a thrown reason for leaving it out. */
function readAnnotation(d: Doc, node: XmlElement, pageCount: number, skipped: string[]): Incoming {
  const subtype = SUBTYPES[localName(node.name)];
  const attr = (name: string) => node.attrs.get(name);
  const pageText = attr("page")?.trim();
  const page = pageText ? Number(pageText) : NaN;
  if (!Number.isInteger(page) || page < 0 || page >= pageCount) throw new Error("page " + (pageText ?? "(none)") + " is not in the document");
  const rect = parseNumbers(attr("rect"));
  if (rect?.length !== 4) throw new Error("no correct rect");

  const dict = d.newDictionary();
  const put = (key: string, value: Obj | undefined) => {
    if (value !== undefined) dict.put(key, value);
  };
  const string = (key: string, value: string | undefined) => put(key, value === undefined ? undefined : d.newString(value));
  const name = (key: string, value: string | undefined) => put(key, value ? d.newName(value) : undefined);
  const real = (key: string, value: string | undefined) => {
    const n = parseNumbers(value);
    if (n?.length === 1) dict.put(key, d.newReal(n[0]));
  };
  const nums = (key: string, value: number[] | undefined) => put(key, value ? array(d, value) : undefined);
  const required = (value: number[] | undefined, what: string, test: (n: number) => boolean) => {
    if (!value || !test(value.length)) throw new Error("no correct " + what);
    return value;
  };

  name("Type", "Annot");
  name("Subtype", subtype);
  nums("Rect", rect);
  dict.put("F", d.newInteger(flagBits(attr("flags"))));
  const annotName = attr("name") ?? "";
  if (annotName) string("NM", annotName);
  nums("C", parseColor(attr("color")));
  nums("IC", parseColor(attr("interior-color")));
  string("T", attr("title"));
  string("Subj", attr("subject"));
  string("M", attr("date"));
  string("CreationDate", attr("creationdate"));
  real("CA", attr("opacity"));
  name("IT", attr("IT") ?? attr("intent"));
  real("Rotate", attr("rotation"));

  const width = parseNumbers(attr("width"));
  const style = attr("style");
  const styles: Record<string, string> = { dash: "D", bevelled: "B", inset: "I", underline: "U", solid: "S" };
  if (width || (style && style !== "cloudy")) {
    const bs = d.newDictionary();
    bs.put("W", d.newReal(width?.[0] ?? 1));
    const s = styles[style ?? ""];
    if (s) bs.put("S", d.newName(s));
    const dashes = parseNumbers(attr("dashes"));
    if (s === "D" && dashes) bs.put("D", array(d, dashes));
    dict.put("BS", bs);
  }
  if (style === "cloudy") {
    const be = d.newDictionary();
    be.put("S", d.newName("C"));
    be.put("I", d.newReal(parseNumbers(attr("intensity"))?.[0] ?? 1));
    dict.put("BE", be);
  }
  const fringe = parseNumbers(attr("fringe"));
  if (fringe?.length === 4) nums("RD", fringe);

  for (const c of elements(node)) {
    if (!KNOWN_CHILDREN.includes(localName(c.name))) skipped.push("The program ignored the unknown element <" + c.name + "> in <" + node.name + ">");
  }
  const contents = child(node, "contents");
  const rich = child(node, "contents-richtext");
  const body = rich && elements(rich)[0];
  if (body) string("RC", '<?xml version="1.0"?>' + serializeXml(body));
  string("Contents", contents ? textOf(contents) : body ? textOf(body).trim() : undefined);

  if (QUAD_KINDS.includes(subtype)) {
    nums("QuadPoints", required(parseNumbers(attr("coords")), "coords", (n) => n > 0 && n % 8 === 0));
  }
  if (subtype === "Text" || subtype === "Stamp" || subtype === "FileAttachment") name("Name", attr("icon"));
  if (subtype === "Text") {
    string("State", attr("state"));
    string("StateModel", attr("statemodel"));
    if (attr("open")) dict.put("Open", d.newBoolean(attr("open") === "yes"));
  }
  if (subtype === "FreeText") {
    const da = child(node, "defaultappearance");
    string("DA", da ? textOf(da) : "0 0 0 rg /Helv 12 Tf");
    const ds = child(node, "defaultstyle");
    if (ds) string("DS", textOf(ds));
    const q = ["left", "centered", "right"].indexOf(attr("justification") ?? "");
    if (q >= 0) dict.put("Q", d.newInteger(q));
    const callout = parseNumbers(attr("callout"));
    if (callout && (callout.length === 4 || callout.length === 6)) {
      nums("CL", callout);
      name("LE", attr("head"));
    }
  }
  if (subtype === "Line") {
    const start = required(parseNumbers(attr("start")), "start", (n) => n === 2);
    const end = required(parseNumbers(attr("end")), "end", (n) => n === 2);
    nums("L", [...start, ...end]);
    real("LL", attr("leaderLength"));
    real("LLE", attr("leaderExtend"));
    real("LLO", attr("leaderOffset"));
    if (attr("caption")) dict.put("Cap", d.newBoolean(attr("caption") === "yes"));
    name("CP", attr("caption-style"));
    const h = parseNumbers(attr("caption-offset-h"))?.[0];
    const v = parseNumbers(attr("caption-offset-v"))?.[0];
    if (h !== undefined || v !== undefined) nums("CO", [h ?? 0, v ?? 0]);
  }
  if ((subtype === "Line" || subtype === "PolyLine") && (attr("head") || attr("tail"))) {
    put("LE", array(d, [d.newName(attr("head") || "None"), d.newName(attr("tail") || "None")]));
  }
  if (subtype === "Polygon" || subtype === "PolyLine") {
    const vertices = child(node, "vertices");
    nums("Vertices", required(vertices && parseNumbers(textOf(vertices)), "vertices", (n) => n >= 4 && n % 2 === 0));
  }
  if (subtype === "Ink") {
    const inklist = child(node, "inklist");
    const strokes = (inklist ? elements(inklist) : [])
      .filter((g) => localName(g.name) === "gesture")
      .map((g) => array(d, required(parseNumbers(textOf(g)), "gesture", (n) => n >= 2 && n % 2 === 0)));
    if (!strokes.length) throw new Error("no correct inklist");
    put("InkList", array(d, strokes));
  }
  if (subtype === "Caret" && attr("symbol") === "paragraph") name("Sy", "P");
  if (subtype === "Redact") {
    const coords = parseNumbers(attr("coords"));
    if (coords && coords.length % 8 === 0) nums("QuadPoints", coords);
    string("OverlayText", attr("overlay-text"));
  }
  if (subtype === "FileAttachment") {
    const file = attr("file") ?? "attachment";
    const data = child(node, "data");
    let spec: Obj | undefined;
    if (data) {
      try {
        const encoding = (data.attrs.get("encoding") ?? data.attrs.get("ENCODING") ?? "hex").toLowerCase();
        const mode = (data.attrs.get("MODE") ?? "filtered").toLowerCase();
        if (data.attrs.get("filter") || (encoding !== "hex" && encoding !== "ascii") || (mode !== "filtered" && encoding !== "hex")) {
          throw new Error("the program cannot read compressed or unknown encodings");
        }
        const bytes = encoding === "hex" ? fromHex(textOf(data)) : new TextEncoder().encode(textOf(data));
        const now = new Date();
        spec = d.addEmbeddedFile(file, attr("mimetype") || "application/octet-stream", bytes, now, now, true);
      } catch (err) {
        skipped.push("Content of attached file " + JSON.stringify(file) + ": " + (err as Error).message);
      }
    }
    if (!spec) {
      const bare = d.newDictionary();
      bare.put("Type", d.newName("Filespec"));
      bare.put("F", d.newString(file));
      bare.put("UF", d.newString(file));
      spec = d.addObject(bare);
    }
    const description = attr("description");
    if (description !== undefined) spec.put("Desc", d.newString(description));
    dict.put("FS", spec);
  }
  const appearance = child(node, "appearance");
  if (appearance) {
    try {
      dict.put("AP", parseAppearance(d, textOf(appearance)));
    } catch (err) {
      skipped.push("Appearance of " + JSON.stringify(annotName) + ": " + (err as Error).message);
    }
  }

  const replyTo = attr("inreplyto");
  if (replyTo !== undefined && attr("replyType")?.toLowerCase() === "group") name("RT", "Group");

  let popup: Obj | undefined;
  const popupNode = child(node, "popup");
  const popupRect = parseNumbers(popupNode?.attrs.get("rect"));
  if (popupNode && popupRect?.length === 4) {
    const p = d.newDictionary();
    p.put("Type", d.newName("Annot"));
    p.put("Subtype", d.newName("Popup"));
    p.put("Rect", array(d, popupRect));
    p.put("F", d.newInteger(flagBits(popupNode.attrs.get("flags"))));
    p.put("Open", d.newBoolean(popupNode.attrs.get("open") === "yes"));
    popup = d.addObject(p);
  }
  return { page, ref: d.addObject(dict), name: annotName, replyTo, popup };
}

/** Add the comments and fill in the form values of an XFDF file. Throws, changing nothing, if it is not sound XML. */
export function importXfdf(doc: MuPDF.PDFDocument, xml: string, options: { fieldsOnly?: boolean } = {}): ImportResult {
  const root = parseXml(xml);
  if (localName(root.name) !== "xfdf") throw new Error("This is not an XFDF file");
  const skipped: string[] = [];
  const incoming: Incoming[] = [];
  const wanted: { name: string; values: string[] }[] = [];
  const pageCount = doc.countPages();

  const readField = (node: XmlElement, prefix: string) => {
    const part = node.attrs.get("name") ?? "";
    const name = prefix ? prefix + "." + part : part;
    const values: string[] = [];
    for (const c of elements(node)) {
      if (localName(c.name) === "field") readField(c, name);
      else if (localName(c.name) === "value") values.push(textOf(c));
      else skipped.push("The program ignored the unknown element <" + c.name + "> in field " + JSON.stringify(name));
    }
    if (values.length) wanted.push({ name, values });
  };

  for (const section of elements(root)) {
    const kind = localName(section.name);
    if (kind === "annots") {
      if (options.fieldsOnly) continue;
      for (const node of elements(section)) {
        if (!Object.hasOwn(SUBTYPES, localName(node.name))) {
          skipped.push("The program ignored the unknown comment element <" + node.name + ">");
          continue;
        }
        try {
          incoming.push(readAnnotation(doc, node, pageCount, skipped));
        } catch (err) {
          const id = node.attrs.get("name");
          skipped.push("<" + node.name + ">" + (id ? " " + JSON.stringify(id) : "") + ": " + (err as Error).message);
        }
      }
    } else if (kind === "fields") {
      for (const node of elements(section)) {
        if (localName(node.name) === "field") readField(node, "");
        else skipped.push("The program ignored the unknown element <" + node.name + "> in <fields>");
      }
    } else if (kind !== "f" && kind !== "ids") {
      skipped.push("The program ignored the unknown element <" + section.name + ">");
    }
  }

  const added = place(doc, incoming, skipped);
  return { added, fieldsSet: setFields(doc, wanted, skipped), skipped };
}

// ---------------------------------------------------------------------------
// FDF
// ---------------------------------------------------------------------------

/** Entries of an annotation that point into its document, or make it do things. */
const NOT_EXCHANGED = ["P", "Popup", "Parent", "IRT", "StructParent", "A", "AA", "Page"];

const pdfName = (name: string) =>
  "/" +
  Array.from(new TextEncoder().encode(name), (b) =>
    b > 32 && b < 127 && !"#()<>[]{}/%".includes(String.fromCharCode(b)) ? String.fromCharCode(b) : "#" + b.toString(16).padStart(2, "0"),
  ).join("");

const pdfString = (value: string) => {
  // Plain ASCII as it is, anything else in UTF-16 with its byte order mark.
  if (/^[\x20-\x7e]*$/.test(value)) return "(" + value.replace(/[\\()]/g, "\\$&") + ")";
  let hex = "FEFF";
  for (let i = 0; i < value.length; i++) hex += value.charCodeAt(i).toString(16).padStart(4, "0");
  return "<" + hex + ">";
};

/** Every markup annotation and form field value in the document, as FDF. */
export function exportFdf(doc: MuPDF.PDFDocument, options: { fileName?: string; fieldsOnly?: boolean } = {}): Uint8Array {
  const encoder = new TextEncoder();
  /** The file's objects; number n is at index n - 1. The first is the catalog. */
  const objects: (Uint8Array[] | null)[] = [null];
  const reserve = () => objects.push(null);
  /** FDF numbers of the document objects already being copied. */
  const copied = new Map<number, number>();
  const queue: [Obj, number][] = [];

  const value = (o: Obj, depth: number): string => {
    if (depth > 64) return "null";
    if (o.isIndirect()) {
      let n = copied.get(o.asIndirect());
      if (!n) {
        if (str(o.get("Type")) === "Page") return "null";
        copied.set(o.asIndirect(), (n = reserve()));
        queue.push([o, n]);
      }
      return n + " 0 R";
    }
    return direct(o, depth);
  };
  const dictionary = (o: Obj, depth: number, omit: string[] = []): string =>
    entries(o)
      .filter(([k]) => !omit.includes(k))
      .map(([k, v]) => pdfName(k) + " " + value(v, depth + 1))
      .join(" ");
  const direct = (o: Obj, depth: number): string => {
    if (o.isDictionary()) return "<<" + dictionary(o, depth) + ">>";
    if (o.isArray()) return "[" + items(o).map((v) => value(v, depth + 1)).join(" ") + "]";
    if (o.isName()) return pdfName(o.asName());
    if (o.isString()) return "<" + toHex(o.asByteString()) + ">";
    if (o.isBoolean()) return String(o.asBoolean());
    if (o.isNumber()) return o.isInteger() ? String(o.asNumber()) : fmt(o.asNumber());
    return "null";
  };

  const found = options.fieldsOnly ? [] : markupAnnotations(doc);
  const numberOf = new Map<number, number>();
  const annots = found.map((f) => {
    const n = reserve();
    if (objectNumber(f.ref)) {
      numberOf.set(objectNumber(f.ref), n);
      copied.set(objectNumber(f.ref), n);
    }
    return n;
  });
  found.forEach((f, i) => {
    let extra = " /Page " + f.page;
    if (f.ref.get("NM").isNull()) extra += " /NM " + pdfString(f.name);
    const parent = f.ref.get("IRT");
    if (!parent.isNull()) {
      const n = numberOf.get(objectNumber(parent));
      const name = nameOf(parent);
      if (n) extra += " /IRT " + n + " 0 R";
      else if (name) extra += " /IRT " + pdfString(name);
    }
    const popup = f.ref.get("Popup");
    if (popup.isDictionary()) {
      const n = reserve();
      objects[n - 1] = [encoder.encode("<<" + dictionary(popup, 0, NOT_EXCHANGED) + " /Parent " + annots[i] + " 0 R>>")];
      extra += " /Popup " + n + " 0 R";
    }
    objects[annots[i] - 1] = [encoder.encode("<<" + dictionary(f.ref, 0, NOT_EXCHANGED) + extra + ">>")];
  });

  // Appearances, attached files and whatever else the annotations refer to.
  for (let next = 0; next < queue.length; next++) {
    const [o, n] = queue[next];
    if (o.isStream()) {
      const data = streamBytes(o, true);
      const head = "<<" + dictionary(o, 0, ["Length"]) + " /Length " + data.length + ">>\nstream\n";
      objects[n - 1] = [encoder.encode(head), data, encoder.encode("\nendstream")];
    } else objects[n - 1] = [encoder.encode(direct(o, 0))];
  }

  const field = (name: string, node: FieldTree): string => {
    let out = "<</T " + pdfString(name);
    if (node.values) {
      const one = (v: string) => (node.type === "Btn" ? pdfName(v) : pdfString(v));
      out += " /V " + (node.values.length === 1 ? one(node.values[0]) : "[" + node.values.map(one).join(" ") + "]");
    }
    if (node.kids.size) out += " /Kids [" + [...node.kids].map(([k, v]) => field(k, v)).join(" ") + "]";
    return out + ">>";
  };
  const fields = [...fieldTree(doc).kids].map(([k, v]) => field(k, v));
  const catalog =
    "<</FDF <<" +
    (options.fileName ? "/F " + pdfString(options.fileName) + " " : "") +
    (annots.length ? "/Annots [" + annots.map((n) => n + " 0 R").join(" ") + "] " : "") +
    (fields.length ? "/Fields [" + fields.join(" ") + "]" : "") +
    ">>>>";
  objects[0] = [encoder.encode(catalog)];

  const chunks: Uint8Array[] = [encoder.encode("%FDF-1.2\n%\xe2\xe3\xcf\xd3\n")];
  objects.forEach((parts, i) => {
    chunks.push(encoder.encode(i + 1 + " 0 obj\n"), ...(parts ?? [encoder.encode("null")]), encoder.encode("\nendobj\n"));
  });
  chunks.push(encoder.encode("trailer\n<</Root 1 0 R>>\n%%EOF\n"));
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** Add the comments and fill in the form values of an FDF file. */
export function importFdf(doc: MuPDF.PDFDocument, bytes: Uint8Array, options: { fieldsOnly?: boolean } = {}): ImportResult {
  if (bytes.length > MAX_FDF) throw new Error("The FDF file is too large");
  const header = new TextDecoder("latin1").decode(bytes.subarray(0, 1024)).indexOf("%FDF-");
  if (header < 0) throw new Error("This is not an FDF file");
  // FDF is PDF syntax without a cross-reference table, which MuPDF reads as a
  // damaged PDF and repairs. It has to be told the file is a PDF: left to read
  // an FDF header, MuPDF 1.28.6 cuts some streams short. The class is taken from the document given, so
  // this module need not load MuPDF itself.
  const Pdf = doc.constructor as typeof MuPDF.PDFDocument;
  const asPdf = bytes.slice();
  asPdf[header + 1] = "P".charCodeAt(0);
  const source = new Pdf(asPdf);
  try {
    const fdf = source.getTrailer().get("Root", "FDF");
    if (!fdf.isDictionary()) throw new Error("This FDF file is damaged. It has no content.");
    const skipped: string[] = [];
    const pageCount = doc.countPages();

    const annots = (options.fieldsOnly ? [] : items(fdf.get("Annots"))).flatMap((ref, i) => {
      if (!ref.isDictionary()) {
        skipped.push("Comment " + (i + 1) + ": it is not a dictionary");
        return [];
      }
      const parent = ref.get("IRT");
      const popup = ref.get("Popup");
      return {
        ref,
        label: "Comment " + (i + 1),
        subtype: str(ref.get("Subtype")) ?? "",
        page: num(ref.get("Page")),
        name: str(ref.get("NM")) ?? "",
        replyTo: parent.isNull() ? undefined : parent.isString() ? parent.asString() : (nameOf(parent) ?? ""),
        popup: popup.isDictionary() ? popup : undefined,
      };
    });
    // Cut the links between them before copying, so each copy brings only its own objects.
    for (const { ref, popup } of annots) {
      for (const key of NOT_EXCHANGED) ref.delete(key);
      if (popup) for (const key of NOT_EXCHANGED) popup.delete(key);
    }

    const map = doc.newGraftMap();
    const copy = (o: Obj): Obj => {
      const out = map.graftObject(o);
      return out.isIndirect() ? out : doc.addObject(out);
    };
    const incoming: Incoming[] = [];
    for (const annot of annots) {
      const { page, subtype, label } = annot;
      if (!Object.hasOwn(KINDS, subtype)) skipped.push(label + ": the program does not support the kind " + JSON.stringify(subtype));
      else if (page === undefined || !Number.isInteger(page) || page < 0 || page >= pageCount) {
        skipped.push(label + ": page " + (page ?? "(none)") + " is not in the document");
      } else {
        const ref = copy(annot.ref);
        ref.put("Type", doc.newName("Annot"));
        incoming.push({ page, ref, name: annot.name, replyTo: annot.replyTo, popup: annot.popup && copy(annot.popup) });
      }
    }
    map.destroy();

    const wanted: { name: string; values: string[] }[] = [];
    const seen = new Set<number>();
    const readField = (node: Obj, prefix: string, depth: number) => {
      const number = objectNumber(node);
      if (depth > 32 || (number && seen.has(number))) return;
      seen.add(number);
      const part = str(node.get("T"));
      const name = part === undefined ? prefix : prefix ? prefix + "." + part : part;
      for (const kid of items(node.get("Kids"))) readField(kid, name, depth + 1);
      const v = node.get("V");
      if (!v.isNull()) wanted.push({ name, values: v.isArray() ? items(v).map((x) => str(x) ?? "") : [str(v) ?? ""] });
    };
    for (const node of items(fdf.get("Fields"))) readField(node, "", 0);

    const added = place(doc, incoming, skipped);
    return { added, fieldsSet: setFields(doc, wanted, skipped), skipped };
  } finally {
    source.destroy();
  }
}
