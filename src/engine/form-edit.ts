/// Making and changing AcroForm fields: text fields, check boxes, radio buttons,
/// drop-downs, lists, buttons and signature fields.
///
/// A field is known by the object number of its widget annotation, which is
/// the id the engine gives for it (annotId) and stays the same through every
/// change made here. Geometry is in page space (see types.ts).
///
/// The functions change the open document directly and throw an Error in plain
/// words when they cannot; making a change one undo step is the caller's
/// business. What is asked is checked before anything is changed.
///
/// How fields are drawn. Every widget is given a real appearance stream, so
/// /NeedAppearances is not relied on (and where a file has it set, the first
/// change made here gives all its widgets appearances and takes it off, since
/// readers would otherwise draw over what is set here):
///  - text fields and drop-downs are laid out by MuPDF (font, size, colour,
///    alignment, comb, several lines, rotation, fill and a solid border), so
///    that a field looks the same before and after MuPDF fills it in. MuPDF
///    draws every border solid and shows passwords in clear, so for a dashed,
///    beveled, inset or underlined border the border part of its stream is
///    replaced here, a password is drawn as asterisks, and a drop-down shows
///    the label of its choice where MuPDF would show the value stored for it;
///  - check boxes, radio buttons, buttons, lists and signature fields are
///    drawn here.
/// When MuPDF fills in a text field it draws it again its own way: call
/// redrawFields afterwards to get the border style, the asterisks and the
/// label back.
///
/// Decisions:
///  - rotation is counted anticlockwise, as /MK /R is, but from the page as
///    shown: 0 is upright for the reader whatever the page's /Rotate;
///  - renaming a field renames the whole field: every widget that shares the
///    name, and for a radio button its whole group. Renaming to a name that is
///    already in use is an error;
///  - a widget that joins an existing field takes that field's own settings
///    (tooltip, flags, options, default value, scripts): those given for the
///    new widget are ignored, and only its look, export value and action are
///    its own;
///  - tab order: "rows" writes /Tabs /R and "columns" /Tabs /C. "manual"
///    puts the widgets in the wanted order within the page's /Annots (other
///    annotations keep their places) and writes /Tabs /A, "annotations array
///    order". ISO 32000-1 (Table 30) has only R, C and S (structure order),
///    and leaves the order open when /Tabs is missing; /A is the value
///    ISO 32000-2 (Table 31) added for exactly this. A page with /Tabs /S, /A,
///    /W or none is read as "manual" in /Annots order.
import type * as MuPDF from "mupdf";
import { customScripts } from "./scripts-hooks";
import type { FieldCalculation, FieldFormat, FieldOption, FieldProps, FieldSummary, FieldType, FieldValidation, FormField, NewField, TabOrder } from "./form-types";
import type { Rect, Rgb } from "./types";

/**
 * MuPDF itself, handed in by whoever loads it (see stamping.ts). Needed to
 * measure the text of button captions and lists.
 */
let mupdf: typeof MuPDF | undefined;
export function useMupdf(module: typeof MuPDF): void {
  mupdf = module;
  metrics.clear();
}

/** The scripts of a field, by what sets them off. */
export interface FieldScripts {
  keystroke?: string;
  format?: string;
  validate?: string;
  calculate?: string;
}

/** For each script: a string to store, null to remove it, undefined to leave it. */
export type ScriptChanges = { [K in keyof FieldScripts]?: string | null };

/** What turns scripts into the settings they were written from, and back. */
export interface ScriptHooks {
  read(aa: FieldScripts): { format: FieldFormat; validation: FieldValidation; calculation: FieldCalculation };
  write(spec: { format?: FieldFormat; validation?: FieldValidation; calculation?: FieldCalculation }): ScriptChanges;
  /** What a field with this format shows for a value. When given, text fields are drawn showing it, their value staying as typed. */
  show?(format: FieldFormat, value: string): { text: string; red?: boolean };
}

let hooks: ScriptHooks | null = null;
/**
 * Without hooks, any script is reported as { kind: "custom" }, and only
 * "none" and "custom" can be written.
 */
export function useScripts(given: ScriptHooks | null): void {
  hooks = given;
}

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;

const GONE = "That form field no longer exists";

// Field flags (ISO 32000-1, tables 221, 226, 228 and 230).
const READ_ONLY = 1;
const REQUIRED = 1 << 1;
const MULTILINE = 1 << 12;
const PASSWORD = 1 << 13;
const NO_TOGGLE_TO_OFF = 1 << 14;
const RADIO = 1 << 15;
const PUSHBUTTON = 1 << 16;
const COMBO = 1 << 17;
const EDIT = 1 << 18;
const SORT = 1 << 19;
const MULTI_SELECT = 1 << 21;
const DO_NOT_SCROLL = 1 << 23;
const COMB = 1 << 24;

// Annotation flags.
const HIDDEN = 1 << 1;
const PRINT = 1 << 2;
const NO_VIEW = 1 << 5;

const MAX_DEPTH = 32;

function need(ok: boolean, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

// ---- Small things about objects --------------------------------------------

function items(value: Obj): Obj[] {
  return value.isArray() ? Array.from({ length: value.length }, (_, i) => value.get(i)) : [];
}

const numberOf = (o: Obj) => (o.isIndirect() ? o.asIndirect() : 0);
const sameObject = (a: Obj, b: Obj) => numberOf(a) !== 0 && numberOf(a) === numberOf(b);

function text(o: Obj): string | undefined {
  if (o.isString()) return o.asString();
  if (o.isName()) return o.asName();
  if (o.isStream()) return o.readStream().asString();
  return undefined;
}

const numberAt = (o: Obj, fallback: number) => (o.isNumber() ? o.asNumber() : fallback);

/**
 * A whole number, such as a set of flags; 0 when it is not one. asNumber
 * gives single precision, which drops the low bits of flags above 2^24 (comb).
 */
function wholeAt(o: Obj): number {
  if (!o.isInteger()) return o.isNumber() ? Math.round(o.asNumber()) : 0;
  const exact = Number(o.resolve().toString());
  return Number.isSafeInteger(exact) ? exact : Math.round(o.asNumber());
}

function keys(dict: Obj): string[] {
  const found: string[] = [];
  if (dict.isDictionary()) dict.forEach((_, key) => found.push(String(key)));
  return found;
}

/** The dictionary under a key, made when missing. */
function dictAt(doc: Doc, owner: Obj, key: string): Obj {
  if (!owner.get(key).isDictionary()) owner.put(key, doc.newDictionary());
  return owner.get(key);
}

function setOrDelete(owner: Obj, key: string, value: unknown): void {
  if (value === null || value === undefined) {
    if (!owner.get(key).isNull()) owner.delete(key);
  } else owner.put(key, value);
}

function removeFrom(list: Obj, object: Obj): void {
  if (!list.isArray()) return;
  for (let i = list.length - 1; i >= 0; i--) if (sameObject(list.get(i), object)) list.delete(i);
}

/** PDF numbers come back in single precision. */
const tidy = (n: number) => Math.round(n * 1000) / 1000;
/** A number as written in a content stream. */
const num = (n: number) => String(Math.round(n * 10000) / 10000);

function toRgb(value: Obj): Rgb | null {
  const c = items(value).map((v) => tidy(numberAt(v, 0)));
  if (c.length === 3) return [c[0], c[1], c[2]];
  if (c.length === 1) return [c[0], c[0], c[0]];
  if (c.length === 4) return [tidy((1 - c[0]) * (1 - c[3])), tidy((1 - c[1]) * (1 - c[3])), tidy((1 - c[2]) * (1 - c[3]))];
  return null;
}

// ---- Pages -----------------------------------------------------------------

function checkPage(doc: Doc, page: number): Obj {
  need(Number.isInteger(page) && page >= 0 && page < doc.countPages(), "Page " + page + " is out of range");
  return doc.findPage(page);
}

interface Geometry {
  /** The page's quarter turns, clockwise. */
  turn: number;
  toPdf(u: number, v: number): [number, number];
  toPage(x: number, y: number): [number, number];
}

/** How page space lies on a page, read from its entries: loading every page would be far too slow. */
function geometryOf(page: Obj): Geometry {
  const box = (name: string): number[] | null => {
    const value = page.getInheritable(name);
    if (!value.isArray() || value.length < 4) return null;
    const n = [0, 1, 2, 3].map((k) => value.get(k).asNumber());
    const rect = [Math.min(n[0], n[2]), Math.min(n[1], n[3]), Math.max(n[0], n[2]), Math.max(n[1], n[3])];
    return rect[2] - rect[0] >= 1 && rect[3] - rect[1] >= 1 ? rect : null;
  };
  let [x0, y0, x1, y1] = box("MediaBox") ?? [0, 0, 612, 792];
  const crop = box("CropBox");
  if (crop) {
    const cut = [Math.max(x0, crop[0]), Math.max(y0, crop[1]), Math.min(x1, crop[2]), Math.min(y1, crop[3])];
    if (cut[2] - cut[0] >= 1 && cut[3] - cut[1] >= 1) [x0, y0, x1, y1] = cut;
  }
  const unit = page.get("UserUnit");
  const u = unit.isNumber() && unit.asNumber() > 0 ? unit.asNumber() : 1;
  const rotate = page.getInheritable("Rotate");
  const turn = rotate.isNumber() ? ((Math.round(rotate.asNumber() / 90) % 4) + 4) % 4 : 0;
  const [w, h] = [(x1 - x0) * u, (y1 - y0) * u];
  const height = turn % 2 ? w : h;
  const s = 1 / u;
  // Takes points from the visible page's bottom-left, y up, to the page's own coordinates.
  const [a, b, c, d, e, f] = [
    [s, 0, 0, s, x0, y0],
    [0, s, -s, 0, x1, y0],
    [-s, 0, 0, -s, x1, y1],
    [0, -s, s, 0, x0, y1],
  ][turn];
  const det = a * d - b * c;
  return {
    turn,
    toPdf: (px, py) => [a * px + c * (height - py) + e, b * px + d * (height - py) + f],
    toPage: (x, y) => [(d * (x - e) - c * (y - f)) / det, height - (a * (y - f) - b * (x - e)) / det],
  };
}

function checkBounds(bounds: Rect): void {
  need(
    Array.isArray(bounds) && bounds.length === 4 && bounds.every(Number.isFinite) && bounds[2] - bounds[0] >= 1 && bounds[3] - bounds[1] >= 1,
    "A field must have a width and a height of 1 pt or more.",
  );
}

function pdfRect(geo: Geometry, bounds: Rect): Rect {
  const [ax, ay] = geo.toPdf(bounds[0], bounds[1]);
  const [bx, by] = geo.toPdf(bounds[2], bounds[3]);
  const r = (v: number) => Math.round(v * 10000) / 10000;
  return [r(Math.min(ax, bx)), r(Math.min(ay, by)), r(Math.max(ax, bx)), r(Math.max(ay, by))];
}

function rectOf(widget: Obj): Rect {
  const r = items(widget.get("Rect")).map((v) => numberAt(v, 0));
  while (r.length < 4) r.push(0);
  return [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];
}

function pageRect(geo: Geometry, widget: Obj): Rect {
  const r = rectOf(widget);
  const [ax, ay] = geo.toPage(r[0], r[1]);
  const [bx, by] = geo.toPage(r[2], r[3]);
  return [tidy(Math.min(ax, bx)), tidy(Math.min(ay, by)), tidy(Math.max(ax, bx)), tidy(Math.max(ay, by))];
}

/** The page's widgets, in the order of its /Annots. One that is not an object of its own has no id and is left out. */
function widgetsOn(page: Obj): Obj[] {
  return items(page.get("Annots")).filter((a) => a.isIndirect() && a.isDictionary() && text(a.get("Subtype")) === "Widget");
}

function findWidget(doc: Doc, page: number, id: number): { pageObject: Obj; widget: Obj } {
  const pageObject = checkPage(doc, page);
  const widget = widgetsOn(pageObject).find((w) => numberOf(w) === id);
  if (!widget) throw new Error(GONE);
  return { pageObject, widget };
}

// ---- The field tree --------------------------------------------------------

function acroForm(doc: Doc, create: true): Obj;
function acroForm(doc: Doc, create?: false): Obj | null;
function acroForm(doc: Doc, create = false): Obj | null {
  const root = doc.getTrailer().get("Root");
  let form = root.get("AcroForm");
  if (!form.isDictionary()) {
    if (!create) return null;
    const made = doc.newDictionary();
    made.put("Fields", doc.newArray());
    made.put("DA", doc.newString("/Helv 0 Tf 0 g"));
    root.put("AcroForm", doc.addObject(made));
    form = root.get("AcroForm");
  }
  if (create && !form.get("Fields").isArray()) form.put("Fields", doc.newArray());
  return form;
}

const FONTS: Record<string, string> = { Helv: "Helvetica", TiRo: "Times-Roman", Cour: "Courier", ZaDb: "ZapfDingbats" };
const FONT_KEY = { sans: "Helv", serif: "TiRo", mono: "Cour" } as const;

/** The form's font of this name in /DR, made when missing. */
function formFont(doc: Doc, key: string): Obj {
  const fonts = dictAt(doc, dictAt(doc, acroForm(doc, true), "DR"), "Font");
  if (fonts.get(key).isNull()) {
    const font = doc.newDictionary();
    font.put("Type", doc.newName("Font"));
    font.put("Subtype", doc.newName("Type1"));
    font.put("BaseFont", doc.newName(FONTS[key]));
    if (key !== "ZaDb") font.put("Encoding", doc.newName("WinAnsiEncoding"));
    fonts.put(key, doc.addObject(font));
  }
  return fonts.get(key);
}

/** Whether a node of the tree only holds other fields. */
function isGroup(node: Obj): boolean {
  return items(node.get("Kids")).some((k) => !k.get("T").isNull()) || node.getInheritable("FT").isNull();
}

/** The field a widget belongs to: itself, or the one it is a kid of. */
function fieldOf(widget: Obj): Obj {
  if (!widget.get("T").isNull()) return widget;
  const parent = widget.get("Parent");
  return parent.isDictionary() ? parent : widget;
}

function widgetsOf(field: Obj): Obj[] {
  const kids = items(field.get("Kids")).filter((k) => k.isDictionary() && k.get("T").isNull());
  return kids.length || field.get("Kids").isArray() ? kids : [field];
}

function nameOf(field: Obj): string {
  const parts: string[] = [];
  let node = field;
  for (let depth = 0; depth < MAX_DEPTH && node.isDictionary(); depth++) {
    const part = text(node.get("T"));
    if (part !== undefined) parts.unshift(part);
    node = node.get("Parent");
  }
  return parts.join(".");
}

function typeOf(field: Obj): FieldType | null {
  const type = text(field.getInheritable("FT"));
  const flags = wholeAt(field.getInheritable("Ff"));
  if (type === "Tx") return "text";
  if (type === "Sig") return "signature";
  if (type === "Ch") return flags & COMBO ? "combo" : "list";
  if (type === "Btn") return flags & PUSHBUTTON ? "button" : flags & RADIO ? "radio" : "checkbox";
  return null;
}

interface Node {
  node: Obj;
  group: boolean;
  type: FieldType | null;
}

/** Every name in the tree, of fields and of the groups that hold them. */
function namesIn(doc: Doc): Map<string, Node> {
  const found = new Map<string, Node>();
  const seen = new Set<number>();
  const walk = (node: Obj, prefix: string, depth: number) => {
    const number = numberOf(node);
    if (depth > MAX_DEPTH || !node.isDictionary() || (number && seen.has(number))) return;
    seen.add(number);
    const part = text(node.get("T"));
    if (part === undefined) return;
    const name = prefix ? prefix + "." + part : part;
    const group = isGroup(node);
    if (!found.has(name)) found.set(name, { node, group, type: group ? null : typeOf(node) });
    if (group) for (const kid of items(node.get("Kids"))) walk(kid, name, depth + 1);
  };
  const form = acroForm(doc);
  if (form) for (const node of items(form.get("Fields"))) walk(node, "", 0);
  return found;
}

function cleanName(name: string): string {
  need(typeof name === "string", "A field name must be text.");
  const parts = name.split(".").map((p) => p.trim());
  need(parts.every((p) => p !== "" && !/\p{Cc}/u.test(p)), "A field name cannot be empty. It cannot start or end with a dot.");
  return parts.join(".");
}

const prefixes = (name: string) => name.split(".").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("."));

/** Where a node is listed: its parent's /Kids, or the form's /Fields. */
function listOf(doc: Doc, node: Obj): Obj {
  const parent = node.get("Parent");
  return parent.isDictionary() ? parent.get("Kids") : acroForm(doc, true).get("Fields");
}

/** Take a node out of the tree, with every group that it leaves empty. */
function detach(doc: Doc, node: Obj): void {
  let current = node;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const parent = current.get("Parent");
    removeFrom(listOf(doc, current), current);
    if (!parent.isDictionary() || items(parent.get("Kids")).length) break;
    current = parent;
  }
}

/** Put a node in the tree under a full name, making the groups on the way. The name must have been checked. */
function attach(doc: Doc, name: string, node: Obj): void {
  const parts = name.split(".");
  const last = parts.pop()!;
  let parent: Obj | null = null;
  let list = acroForm(doc, true).get("Fields");
  for (const part of parts) {
    let next = items(list).find((n) => n.isDictionary() && text(n.get("T")) === part);
    if (next) need(isGroup(next), JSON.stringify(part) + " is a field. It cannot contain other fields.");
    else {
      const made = doc.newDictionary();
      made.put("T", doc.newString(part));
      made.put("Kids", doc.newArray());
      if (parent) made.put("Parent", parent);
      next = doc.addObject(made);
      list.push(next);
    }
    if (!next.get("Kids").isArray()) next.put("Kids", doc.newArray());
    parent = next;
    list = next.get("Kids");
  }
  node.put("T", doc.newString(last));
  if (parent) node.put("Parent", parent);
  else if (!node.get("Parent").isNull()) node.delete("Parent");
  list.push(node);
}

/** What belongs to a field rather than to one of its widgets. */
const FIELD_KEYS = ["FT", "T", "TU", "TM", "Ff", "V", "DV", "Opt", "MaxLen", "TI", "I", "Lock", "SV"];
const SCRIPT_KEYS = { keystroke: "K", format: "F", validate: "V", calculate: "C" } as const;

/** Make a field that is its own widget into a field with that widget as its kid, so that it can have more. */
function split(doc: Doc, widget: Obj): Obj {
  const made = doc.newDictionary();
  for (const key of FIELD_KEYS) {
    const value = widget.get(key);
    if (value.isNull()) continue;
    made.put(key, value);
    widget.delete(key);
  }
  for (const key of ["DA", "Q"]) if (!widget.get(key).isNull()) made.put(key, widget.get(key));
  const actions = widget.get("AA");
  if (actions.isDictionary()) {
    const moved = doc.newDictionary();
    for (const key of Object.values(SCRIPT_KEYS)) {
      if (actions.get(key).isNull()) continue;
      moved.put(key, actions.get(key));
      actions.delete(key);
    }
    if (keys(moved).length) made.put("AA", moved);
    if (!keys(actions).length) widget.delete("AA");
  }
  const parent = widget.get("Parent");
  const list = listOf(doc, widget);
  const field = doc.addObject(made);
  const at = items(list).findIndex((n) => sameObject(n, widget));
  if (at >= 0) list.put(at, field);
  else list.push(field);
  if (parent.isDictionary()) field.put("Parent", parent);
  const kids = doc.newArray();
  kids.push(widget);
  field.put("Kids", kids);
  widget.put("Parent", field);
  const order = acroForm(doc, true).get("CO");
  items(order).forEach((entry, i) => {
    if (sameObject(entry, widget)) order.put(i, field);
  });
  return field;
}

// ---- Scripts and the calculation order -------------------------------------

function readScripts(field: Obj): FieldScripts {
  const actions = field.get("AA");
  const scripts: FieldScripts = {};
  if (!actions.isDictionary()) return scripts;
  for (const [name, key] of Object.entries(SCRIPT_KEYS) as [keyof FieldScripts, string][]) {
    const action = actions.get(key);
    if (action.isDictionary() && text(action.get("S")) === "JavaScript") scripts[name] = text(action.get("JS")) ?? "";
  }
  return scripts;
}

type ScriptSpec = { format?: FieldFormat; validation?: FieldValidation; calculation?: FieldCalculation };

/** The scripts to store for what was asked: checked, and worked out, before anything is changed. */
function scriptsFor(spec: ScriptSpec): ScriptChanges {
  if (hooks) return hooks.write(spec);
  const out: ScriptChanges = {};
  const plain = (part: { kind: string; script?: string } | undefined): string | null | undefined => {
    if (!part) return undefined;
    if (part.kind === "none") return null;
    need(part.kind === "custom" && typeof part.script === "string", "You can set only custom scripts here, not other formats, validations or calculations.");
    return part.script;
  };
  if (spec.format) {
    out.format = plain(spec.format);
    out.keystroke = null;
  }
  if (spec.validation) out.validate = plain(spec.validation);
  if (spec.calculation) out.calculate = plain(spec.calculation);
  return out;
}

function writeScripts(doc: Doc, field: Obj, scripts: ScriptChanges): void {
  for (const [name, key] of Object.entries(SCRIPT_KEYS) as [keyof FieldScripts, string][]) {
    const script = scripts[name];
    if (script === undefined) continue;
    if (script === null) {
      const actions = field.get("AA");
      if (actions.isDictionary() && !actions.get(key).isNull()) actions.delete(key);
    } else {
      const action = doc.newDictionary();
      action.put("S", doc.newName("JavaScript"));
      action.put("JS", doc.newString(script));
      dictAt(doc, field, "AA").put(key, action);
    }
  }
  if (field.get("AA").isDictionary() && !keys(field.get("AA")).length) field.delete("AA");
}

function setCalculated(doc: Doc, field: Obj, calculated: boolean): void {
  const form = acroForm(doc, true);
  const order = form.get("CO");
  if (!calculated) {
    removeFrom(order, field);
    if (order.isArray() && !order.length) form.delete("CO");
  } else if (!items(order).some((entry) => sameObject(entry, field))) {
    if (!order.isArray()) form.put("CO", doc.newArray());
    form.get("CO").push(field);
  }
}

/** The names of the fields whose values are worked out, in the order they are worked out in. */
export function calculationOrder(doc: Doc): string[] {
  const form = acroForm(doc);
  return form ? items(form.get("CO")).filter((f) => f.isDictionary()).map(nameOf) : [];
}

/** Put the calculated fields in another order: the same names calculationOrder gives, each once. */
export function setCalculationOrder(doc: Doc, names: string[]): void {
  const form = acroForm(doc);
  const now = form ? items(form.get("CO")).filter((f) => f.isDictionary()) : [];
  const byName = new Map(now.map((f) => [nameOf(f), f]));
  need(
    names.length === now.length && new Set(names).size === names.length && names.every((n) => byName.has(n)),
    "The calculation order must contain the same fields as before, each one time.",
  );
  if (!form || !now.length) return;
  const order = doc.newArray();
  for (const name of names) order.push(byName.get(name)!);
  form.put("CO", order);
}

// ---- Text for the appearances drawn here -----------------------------------

/** The characters WinAnsiEncoding puts at codes 0x80 to 0x9F; 0 marks an unused code. */
const WIN_ANSI_HIGH = [
  0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017d, 0,
  0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e, 0x0178,
];

const metrics = new Map<string, MuPDF.Font>();
/** From the fonts' AFM files: how far glyphs reach above and below the baseline, in ems. */
const REACH: Record<string, [number, number]> = { Helv: [0.718, 0.207], TiRo: [0.683, 0.217], Cour: [0.629, 0.157] };

/** A line as a hex string of WinAnsi codes, and its width in ems. Throws, naming the character, when the standard fonts cannot write one. */
function encode(line: string, fontKey: string): { hex: string; width: number } {
  if (!mupdf) throw new Error("The form editor did not receive MuPDF (useMupdf).");
  let font = metrics.get(fontKey);
  if (!font) metrics.set(fontKey, (font = new mupdf.Font(FONTS[fontKey])));
  let hex = "";
  let width = 0;
  for (const ch of line) {
    const uni = ch.codePointAt(0)!;
    let code = (uni >= 0x20 && uni <= 0x7e) || (uni >= 0xa0 && uni <= 0xff) ? uni : 0;
    const high = WIN_ANSI_HIGH.indexOf(uni);
    if (!code && uni && high >= 0) code = 0x80 + high;
    need(code !== 0, "The standard fonts cannot write the character \"" + ch + "\" (U+" + uni.toString(16).toUpperCase().padStart(4, "0") + ")");
    hex += code.toString(16).padStart(2, "0");
    width += font.advanceGlyph(font.encodeCharacter(uni));
  }
  return { hex: "<" + hex + ">", width };
}

interface TextLook {
  /** The font's name in /DR. */
  font: string;
  size: number;
  color: Rgb;
}

/** A default appearance string, as far as it is needed: the font, its size and the colour of the text. */
function parseDA(da: string | undefined): TextLook {
  const look: TextLook = { font: "Helv", size: 0, color: [0, 0, 0] };
  const words = (da ?? "").trim().split(/\s+/);
  const n = (i: number) => tidy(Number(words[i]) || 0);
  words.forEach((word, i) => {
    if (word === "Tf" && i >= 2) {
      look.font = words[i - 2].replace(/^\//, "");
      look.size = n(i - 1);
    } else if (word === "g" && i >= 1) look.color = [n(i - 1), n(i - 1), n(i - 1)];
    else if (word === "rg" && i >= 3) look.color = [n(i - 3), n(i - 2), n(i - 1)];
    else if (word === "k" && i >= 4) {
      const k = n(i - 1);
      look.color = [tidy((1 - n(i - 4)) * (1 - k)), tidy((1 - n(i - 3)) * (1 - k)), tidy((1 - n(i - 2)) * (1 - k))];
    }
  });
  return look;
}

const writeDA = (look: TextLook) => "/" + look.font + " " + num(look.size) + " Tf " + look.color.map(num).join(" ") + " rg";

function textLook(doc: Doc, widget: Obj): TextLook {
  const own = text(widget.getInheritable("DA"));
  if (own !== undefined) return parseDA(own);
  const form = acroForm(doc);
  return parseDA(form ? text(form.get("DA")) : undefined);
}

/** Which of the three families a font of the form is. */
function family(doc: Doc, key: string): "sans" | "serif" | "mono" {
  const form = acroForm(doc);
  const base = (form && text(form.get("DR", "Font", key, "BaseFont"))) ?? "";
  const name = base + " " + key;
  if (/cour|mono|consol/i.test(name)) return "mono";
  if (/times|tiro|serif|roman|georgia|garamond/i.test(name) && !/sans/i.test(name)) return "serif";
  return "sans";
}

/** One of the three fonts drawn with here, for whatever font the field names. */
const drawnFont = (doc: Doc, key: string) => FONT_KEY[family(doc, key)];

// ---- Appearances -----------------------------------------------------------

const STYLE_NAME = { solid: "S", dashed: "D", beveled: "B", inset: "I", underline: "U" } as const;
type BorderStyle = keyof typeof STYLE_NAME;
const styleOf = (name: string | undefined) => (Object.keys(STYLE_NAME) as BorderStyle[]).find((s) => STYLE_NAME[s] === name) ?? "solid";

/** The mark of each check style: its character in ZapfDingbats, and the box its ink fills in thousandths of an em. */
const MARKS = {
  check: ["4", [35, -12, 810, 705]],
  circle: ["l", [35, -15, 758, 708]],
  cross: ["8", [38, -15, 643, 705]],
  diamond: ["u", [35, -12, 753, 703]],
  square: ["n", [35, 0, 725, 690]],
  star: ["H", [38, -12, 780, 705]],
} as const;
type CheckStyle = keyof typeof MARKS;
const checkStyleOf = (caption: string | undefined, radio: boolean): CheckStyle =>
  (Object.keys(MARKS) as CheckStyle[]).find((s) => MARKS[s][0] === caption) ?? (radio ? "circle" : "check");

/** A widget's box as its appearance is drawn: turned so that its contents are upright. */
interface Look {
  width: number;
  height: number;
  /** Takes the upright box to the widget's rectangle; null when it is not turned. */
  matrix: number[] | null;
  border: Rgb | null;
  fill: Rgb | null;
  /** The width of the border; 0 when there is none. */
  line: number;
  style: BorderStyle;
  dash: number[];
}

function borderWidthOf(widget: Obj): number {
  const style = widget.get("BS");
  if (style.isDictionary()) return tidy(numberAt(style.get("W"), 1));
  const border = widget.get("Border");
  return border.isArray() && border.length >= 3 ? tidy(numberAt(border.get(2), 1)) : 1;
}

function lookOf(widget: Obj): Look {
  const rect = rectOf(widget);
  const [w, h] = [rect[2] - rect[0], rect[3] - rect[1]];
  const turn = ((Math.round(numberAt(widget.get("MK", "R"), 0) / 90) % 4) + 4) % 4;
  const border = toRgb(widget.get("MK", "BC"));
  const dash = items(widget.get("BS", "D")).map((v) => numberAt(v, 3)).filter((v) => v > 0);
  return {
    width: turn % 2 ? h : w,
    height: turn % 2 ? w : h,
    matrix: [null, [0, 1, -1, 0, w, 0], [-1, 0, 0, -1, w, h], [0, -1, 1, 0, 0, h]][turn],
    border,
    fill: toRgb(widget.get("MK", "BG")),
    line: border ? Math.max(0, borderWidthOf(widget)) : 0,
    style: styleOf(text(widget.get("BS", "S"))),
    dash: dash.length ? dash : [3],
  };
}

/** How far inside the box its contents start. */
const insetOf = (look: Look) => look.line * (look.style === "beveled" || look.style === "inset" ? 2 : 1);

const fillOp = (c: readonly number[]) => c.map(num).join(" ") + " rg\n";
const strokeOp = (c: readonly number[]) => c.map(num).join(" ") + " RG\n";
const list = (...v: number[]) => v.map(num).join(" ");

function circle(cx: number, cy: number, r: number): string {
  const k = r * 0.5523;
  return (
    list(cx + r, cy) + " m\n" +
    list(cx + r, cy + k, cx + k, cy + r, cx, cy + r) + " c\n" +
    list(cx - k, cy + r, cx - r, cy + k, cx - r, cy) + " c\n" +
    list(cx - r, cy - k, cx - k, cy - r, cx, cy - r) + " c\n" +
    list(cx + k, cy - r, cx + r, cy - k, cx + r, cy) + " c\nh\n"
  );
}

/** The fill and the border of a widget; pressed, when asked; and round, for radio buttons. */
function box(look: Look, round = false, down = false): string {
  const { width: w, height: h, line } = look;
  const fill = down ? (look.fill ? look.fill.map((c) => c * 0.75) : [0.75, 0.75, 0.75]) : look.fill;
  const dashed = look.style === "dashed" ? "[" + look.dash.map(num).join(" ") + "] 0 d\n" : "";
  let out = "q\n";
  if (round) {
    const r = Math.min(w, h) / 2;
    if (fill) out += fillOp(fill) + circle(w / 2, h / 2, r) + "f\n";
    if (line > 0) out += num(line) + " w\n" + strokeOp(look.border!) + dashed + circle(w / 2, h / 2, Math.max(0.1, r - line / 2)) + "S\n";
    return out + "Q\n";
  }
  if (fill) out += fillOp(fill) + list(0, 0, w, h) + " re\nf\n";
  if (line > 0) {
    out += num(line) + " w\n" + strokeOp(look.border!);
    if (look.style === "underline") out += list(0, line / 2) + " m\n" + list(w, line / 2) + " l\nS\n";
    else {
      if (look.style === "beveled" || look.style === "inset") {
        const [a, b] = [line, 2 * line];
        const raised = (look.style === "beveled") !== down;
        const [upper, lower] = look.style === "inset" ? [0.5, 0.75] : raised ? [1, 0.5] : [0.5, 1];
        out +=
          num(upper) + " g\n" + list(a, a) + " m\n" + list(a, h - a) + " l\n" + list(w - a, h - a) + " l\n" + list(w - b, h - b) + " l\n" + list(b, h - b) + " l\n" + list(b, b) + " l\nf\n" +
          num(lower) + " g\n" + list(a, a) + " m\n" + list(b, b) + " l\n" + list(w - b, b) + " l\n" + list(w - b, h - b) + " l\n" + list(w - a, h - a) + " l\n" + list(w - a, a) + " l\nf\n";
      }
      out += dashed + list(line / 2, line / 2, w - line, h - line) + " re\nS\n";
    }
  }
  return out + "Q\n";
}

function formStream(doc: Doc, look: Look, content: string, fonts: string[]): Obj {
  const dict = doc.newDictionary();
  dict.put("Type", doc.newName("XObject"));
  dict.put("Subtype", doc.newName("Form"));
  dict.put("BBox", [0, 0, look.width, look.height]);
  if (look.matrix) dict.put("Matrix", look.matrix);
  const resources = doc.newDictionary();
  if (fonts.length) {
    const used = doc.newDictionary();
    for (const key of fonts) used.put(key, formFont(doc, key));
    resources.put("Font", used);
  }
  dict.put("Resources", resources);
  return doc.addStream(content, dict);
}

/** On states that have been decided but not drawn yet, by widget. */
const pendingStates = new Map<number, string>();

/** The name of the appearance a check box or radio button shows when it is on. */
function onState(widget: Obj): string {
  const pending = pendingStates.get(numberOf(widget));
  if (pending !== undefined) return pending;
  const normal = widget.get("AP", "N");
  const state = !normal.isStream() ? keys(normal).find((k) => k !== "Off") : undefined;
  if (state !== undefined) return state;
  const shown = text(widget.get("AS"));
  return shown !== undefined && shown !== "Off" ? shown : "Yes";
}

function drawCheck(doc: Doc, widget: Obj, radio: boolean): void {
  const look = lookOf(widget);
  const style = checkStyleOf(text(widget.get("MK", "CA")), radio);
  const round = radio && style === "circle";
  const { size, color } = textLook(doc, widget);
  const [glyph, [x0, y0, x1, y1]] = MARKS[style];
  const pad = insetOf(look) + 1;
  const room = [Math.max(1, look.width - 2 * pad), Math.max(1, look.height - 2 * pad)];
  const fitted = Math.min((room[0] * 1000) / (x1 - x0), (room[1] * 1000) / (y1 - y0)) * (round ? 0.5 : 0.85);
  const used = size > 0 ? size : fitted;
  const at = [look.width / 2 - ((x0 + x1) / 2000) * used, look.height / 2 - ((y0 + y1) / 2000) * used];
  const mark = "q\nBT\n" + fillOp(color) + "/ZaDb " + num(used) + " Tf\n" + at.map(num).join(" ") + " Td\n(" + glyph + ") Tj\nET\nQ\n";
  const state = onState(widget);
  const states = (down: boolean) => {
    const made = doc.newDictionary();
    made.put(doc.newName(state), formStream(doc, look, box(look, round, down) + mark, ["ZaDb"]));
    made.put("Off", formStream(doc, look, box(look, round, down), []));
    return made;
  };
  const appearance = doc.newDictionary();
  appearance.put("N", states(false));
  appearance.put("D", states(true));
  widget.put("AP", appearance);
  const shown = text(widget.get("AS"));
  if (shown !== "Off" && shown !== state) widget.put("AS", doc.newName("Off"));
}

function drawButton(doc: Doc, widget: Obj): void {
  const look = lookOf(widget);
  const { font, size, color } = textLook(doc, widget);
  const key = drawnFont(doc, font);
  const caption = text(widget.get("MK", "CA")) ?? "";
  const pad = insetOf(look) + 1;
  const [reach, drop] = REACH[key];
  let words = "";
  if (caption) {
    const line = encode(caption, key);
    const room = [Math.max(1, look.width - 2 * pad), Math.max(1, look.height - 2 * pad)];
    const used = size > 0 ? size : Math.max(4, Math.min(12, room[1] / (reach + drop), line.width > 0 ? room[0] / line.width : 12));
    const at = [(look.width - line.width * used) / 2, (look.height - (reach - drop) * used) / 2];
    words =
      "q\n" + list(pad, pad, room[0], room[1]) + " re\nW\nn\nBT\n" + fillOp(color) +
      "/" + key + " " + num(used) + " Tf\n" + at.map(num).join(" ") + " Td\n" + line.hex + " Tj\nET\nQ\n";
  }
  const appearance = doc.newDictionary();
  appearance.put("N", formStream(doc, look, box(look) + words, caption ? [key] : []));
  appearance.put("D", formStream(doc, look, box(look, false, true) + words, caption ? [key] : []));
  widget.put("AP", appearance);
  // Show the pressed look while it is pressed.
  widget.put("H", doc.newName("P"));
}

function drawEmpty(doc: Doc, widget: Obj): void {
  const look = lookOf(widget);
  const appearance = doc.newDictionary();
  appearance.put("N", formStream(doc, look, box(look), []));
  widget.put("AP", appearance);
}

function readOptions(field: Obj): FieldOption[] {
  return items(field.getInheritable("Opt")).map((o) => {
    const value = (o.isArray() ? text(o.get(0)) : text(o)) ?? "";
    return { label: (o.isArray() ? text(o.get(1)) : undefined) ?? value, value };
  });
}

function selected(field: Obj): string[] {
  const value = field.getInheritable("V");
  return value.isArray() ? items(value).map((v) => text(v) ?? "") : value.isNull() ? [] : [text(value) ?? ""];
}

/** A list with its chosen lines marked, which MuPDF's own drawing does not do. */
function drawList(doc: Doc, widget: Obj): void {
  const look = lookOf(widget);
  const field = fieldOf(widget);
  const { font, size, color } = textLook(doc, widget);
  const key = drawnFont(doc, font);
  const used = size > 0 ? size : 12;
  const [reach, drop] = REACH[key];
  const pad = insetOf(look);
  const step = used * 1.2;
  const chosen = new Set(selected(field));
  let marks = "";
  let words = "BT\n" + fillOp(color) + "/" + key + " " + num(used) + " Tf\n";
  readOptions(field).forEach((option, row) => {
    const bottom = look.height - pad - (row + 1) * step;
    if (bottom + step < pad) return;
    if (chosen.has(option.value)) marks += "0.6 0.757 0.855 rg\n" + list(pad, bottom, look.width - 2 * pad, step) + " re\nf\n";
    const baseline = bottom + (step - (reach + drop) * used) / 2 + drop * used;
    words += "1 0 0 1 " + list(pad + 2, baseline) + " Tm\n" + encode(option.label, key).hex + " Tj\n";
  });
  const clip = list(pad, pad, Math.max(0, look.width - 2 * pad), Math.max(0, look.height - 2 * pad)) + " re\nW\nn\n";
  const appearance = doc.newDictionary();
  appearance.put("N", formStream(doc, look, box(look) + "/Tx BMC\nq\n" + clip + marks + words + "ET\nQ\nEMC\n", [key]));
  widget.put("AP", appearance);
}

/**
 * Have MuPDF draw text fields and drop-downs (and lists that could not be
 * drawn here), then put right what it does not do: the border styles other
 * than solid, and hiding passwords.
 */
function drawByMupdf(doc: Doc, pageIndex: number, widgets: Obj[]): void {
  const wanted = new Map(widgets.map((w) => [numberOf(w), w]));
  // MuPDF takes far longer over a widget that has no appearance at all (about 3 ms each) than over one to draw again.
  for (const widget of widgets) if (!widget.get("AP", "N").isStream()) drawEmpty(doc, widget);
  const page = doc.loadPage(pageIndex) as MuPDF.PDFPage;
  const loaded = page.getWidgets();
  try {
    for (const live of loaded) {
      const widget = wanted.get(live.getObject().asIndirect());
      if (!widget) continue;
      wanted.delete(numberOf(widget));
      const field = fieldOf(widget);
      const value = field.getInheritable("V");
      // MuPDF draws the value as it is stored: a password in clear, and a choice's stored value where its label belongs.
      const type = typeOf(field);
      const flags = wholeAt(field.getInheritable("Ff"));
      let shown: string | undefined;
      if (type === "text" && flags & PASSWORD && value.isString()) shown = "*".repeat([...value.asString()].length);
      else if (type === "combo" && value.isString()) shown = readOptions(field).find((o) => o.value === value.asString())?.label;
      // A value with a format (a number as money, a date in its pattern) is drawn as the format shows it.
      let red: string | null | undefined;
      if (type === "text" && shown === undefined && hooks?.show && value.isString()) {
        const { format } = readScriptSettings(field);
        // A format script of the file's own is run when something is there to run it.
        const formatted = format.kind === "none" ? null : format.kind === "custom" ? customScripts()?.format(doc, nameOf(field), value.asString()) : hooks.show(format, value.asString());
        if (formatted) {
          shown = formatted.text;
          if (formatted.red) {
            red = text(widget.get("DA")) ?? null;
            const da = text(widget.getInheritable("DA")) ?? text(acroForm(doc)?.get("DA") ?? doc.newNull()) ?? "/Helv 0 Tf";
            widget.put("DA", doc.newString(inRed(da)));
          }
        }
      }
      const hide = shown !== undefined && shown !== value.asString();
      const own = hide && !field.get("V").isNull();
      if (hide) field.put("V", doc.newString(shown!));
      try {
        // MuPDF writes an appearance into the file only for a widget it has been told has changed.
        live.setFlags(wholeAt(widget.get("F")));
        live.update();
      } finally {
        if (own) field.put("V", value);
        else if (hide) field.delete("V");
        if (red === null) widget.delete("DA");
        else if (red !== undefined) widget.put("DA", doc.newString(red));
      }
      const look = lookOf(widget);
      const stream = widget.get("AP", "N");
      if (look.style === "solid" || look.line <= 0 || !stream.isStream()) continue;
      // Its stream is: /Tx BMC, q, the fill and border, then the clip and the text.
      const drawn = /^\/Tx BMC\nq\n[\s\S]*?((?:[-\d.]+ ){4}re\nW\nn\n[\s\S]*)$/.exec(stream.readStream().asString());
      if (drawn) stream.writeStream(box(look) + "/Tx BMC\nq\n" + drawn[1]);
    }
  } finally {
    for (const live of loaded) live.destroy();
    page.destroy();
  }
  need(wanted.size === 0, "The program cannot show the fields on this page. Close the page and open it again.");
}

/** A default appearance string with its colour changed to red. */
function inRed(da: string): string {
  const kept: string[] = [];
  let numbers: string[] = [];
  for (const word of da.split(/\s+/).filter((w) => w)) {
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) numbers.push(word);
    else {
      // The numbers before a colour operator go with it; before anything else they stay.
      if (!["g", "rg", "k"].includes(word)) kept.push(...numbers, word);
      numbers = [];
    }
  }
  return [...kept, ...numbers, "1 0 0 rg"].join(" ");
}

/** Which page each widget is on. The page objects are numbered when first needed. */
function pageFinder(doc: Doc, known?: { object: Obj; index: number }) {
  const numbers = pageNumbers(doc);
  return (widget: Obj): number => {
    const owner = widget.get("P");
    if (known && sameObject(owner, known.object)) return known.index;
    const index = numbers().get(numberOf(owner));
    if (index !== undefined && widgetsOn(doc.findPage(index)).some((w) => sameObject(w, widget))) return index;
    // /P is optional, and can be wrong: look for the page that lists the widget.
    for (let i = 0; i < doc.countPages(); i++) if (widgetsOn(doc.findPage(i)).some((w) => sameObject(w, widget))) return i;
    return -1;
  };
}

/** Draw widgets again from what their dictionaries now say. */
function redraw(doc: Doc, widgets: Obj[], pageOf: (widget: Obj) => number): void {
  const byMupdf = new Map<number, Obj[]>();
  const seen = new Set<number>();
  for (const widget of widgets) {
    if (seen.has(numberOf(widget))) continue;
    seen.add(numberOf(widget));
    const type = typeOf(fieldOf(widget));
    if (type === "checkbox" || type === "radio") drawCheck(doc, widget, type === "radio");
    else if (type === "button") drawButton(doc, widget);
    else if (type === "signature") drawEmpty(doc, widget);
    else if (type !== null) {
      if (type === "list") {
        try {
          drawList(doc, widget);
          continue;
        } catch {
          // Text the standard fonts cannot write: MuPDF has more fonts to draw it with.
        }
      }
      const index = pageOf(widget);
      if (index >= 0) byMupdf.set(index, [...(byMupdf.get(index) ?? []), widget]);
    }
  }
  for (const [index, group] of byMupdf) drawByMupdf(doc, index, group);
}

/**
 * A file that tells readers to draw its fields themselves (/NeedAppearances)
 * would have them draw over what is set here, in their own way. So once
 * fields are made or changed here, every widget in the file that has no
 * appearance is given one, and the file stops asking.
 */
function settleAppearances(doc: Doc): void {
  const form = acroForm(doc);
  const asks = form?.get("NeedAppearances");
  if (!form || !asks || !asks.isBoolean() || !asks.asBoolean()) return;
  try {
    for (let index = 0; index < doc.countPages(); index++) {
      const bare = widgetsOn(doc.findPage(index)).filter((w) => !w.get("AP", "N").isDictionary());
      if (bare.length) redraw(doc, bare, () => index);
    }
  } catch {
    // Something of the file's own could not be drawn here: readers go on drawing its fields.
    return;
  }
  form.delete("NeedAppearances");
}

/**
 * Draw fields of a page again in this module's way, after their values were
 * changed by other means (MuPDF draws a text field it fills in with a plain
 * solid border and a password in clear). All the page's fields when no ids
 * are given.
 */
export function redrawFields(doc: Doc, page: number, ids?: number[]): void {
  const object = checkPage(doc, page);
  const widgets = widgetsOn(object).filter((w) => !ids || ids.includes(numberOf(w)));
  redraw(doc, widgets, () => page);
  settleAppearances(doc);
}

/**
 * Draw again the fields that show a value as text (text fields, drop-downs
 * and lists), wherever in the document they are: those named, or all of them
 * when `names` is null. For after values were changed by other means: filled
 * in, worked out by a calculation, imported or reset. Check boxes and the
 * like are left as their maker drew them.
 */
export function redrawValues(doc: Doc, names: string[] | null): void {
  const wanted = names && new Set(names);
  if (wanted && !wanted.size) return;
  const count = doc.countPages();
  for (let index = 0; index < count; index++) {
    const group = widgetsOn(doc.findPage(index)).filter((w) => {
      const field = fieldOf(w);
      const type = typeOf(field);
      return (type === "text" || type === "combo" || type === "list") && (!wanted || wanted.has(nameOf(field)));
    });
    if (group.length) redraw(doc, group, () => index);
  }
}

// ---- Reading ---------------------------------------------------------------

const visibilityOf = (flags: number): FieldProps["visibility"] =>
  flags & HIDDEN ? "hidden" : flags & NO_VIEW ? (flags & PRINT ? "print-only" : "hidden") : flags & PRINT ? "visible" : "no-print";

/** A state of a check box or radio button as the value it stands for: itself, or what the field's /Opt gives for it. */
function valueOfState(field: Obj, state: string): string {
  const named = field.getInheritable("Opt");
  if (named.isArray() && /^\d+$/.test(state)) return text(named.get(Number(state))) ?? state;
  return state;
}

function readAction(widget: Obj, pageNumber: () => Map<number, number>): NonNullable<FieldProps["action"]> {
  const action = widget.get("A");
  const kind = action.isDictionary() ? text(action.get("S")) : undefined;
  if (kind === "ResetForm") return { kind: "reset" };
  if (kind === "Named" && text(action.get("N")) === "Print") return { kind: "print" };
  if (kind === "URI") return { kind: "uri", uri: text(action.get("URI")) ?? "" };
  if (kind === "JavaScript") return { kind: "custom", script: text(action.get("JS")) ?? "" };
  if (kind === "GoTo") {
    const target = action.get("D");
    const page = target.isArray() ? pageNumber().get(numberOf(target.get(0))) : undefined;
    if (page !== undefined) return { kind: "page", page };
  }
  return { kind: "none" };
}

function readScriptSettings(field: Obj) {
  const scripts = readScripts(field);
  if (hooks) return hooks.read(scripts);
  const custom = (script: string | undefined) => (script === undefined ? ({ kind: "none" } as const) : ({ kind: "custom", script } as const));
  return { format: custom(scripts.format ?? scripts.keystroke), validation: custom(scripts.validate), calculation: custom(scripts.calculate) };
}

function readField(doc: Doc, geo: Geometry, widget: Obj, tabIndex: number, pageNumber: () => Map<number, number>): FormField | null {
  const field = fieldOf(widget);
  const type = typeOf(field);
  if (!type) return null;
  const flags = wholeAt(field.getInheritable("Ff"));
  const look = textLook(doc, widget);
  const shown = text(widget.get("AS"));
  const quarter = Math.round(numberAt(widget.get("MK", "R"), 0) / 90) - geo.turn;
  const out: FormField = {
    id: numberOf(widget),
    type,
    tabIndex,
    value: "",
    on: false,
    name: nameOf(field),
    tooltip: text(field.get("TU")) ?? "",
    required: (flags & REQUIRED) !== 0,
    readOnly: (flags & READ_ONLY) !== 0,
    visibility: visibilityOf(wholeAt(widget.get("F"))),
    bounds: pageRect(geo, widget),
    rotation: ([0, 90, 180, 270] as const)[((quarter % 4) + 4) % 4],
    borderColor: toRgb(widget.get("MK", "BC")),
    borderWidth: borderWidthOf(widget),
    borderStyle: styleOf(text(widget.get("BS", "S"))),
    fillColor: toRgb(widget.get("MK", "BG")),
    textFont: family(doc, look.font),
    textSize: look.size,
    textColor: look.color,
  };
  if (type === "text" || type === "combo" || type === "list") {
    out.value = selected(field).join("\n");
    out.defaultValue = text(field.getInheritable("DV")) ?? "";
  }
  if (type === "text") {
    const align = numberAt(widget.getInheritable("Q"), 0);
    out.align = align === 1 ? "center" : align === 2 ? "right" : "left";
    out.multiline = (flags & MULTILINE) !== 0;
    out.password = (flags & PASSWORD) !== 0;
    out.maxLength = Math.max(0, numberAt(field.getInheritable("MaxLen"), 0));
    out.comb = (flags & COMB) !== 0;
    out.scroll = (flags & DO_NOT_SCROLL) === 0;
  }
  if (type === "text" || type === "combo") Object.assign(out, readScriptSettings(field));
  if (type === "combo" || type === "list") {
    out.options = readOptions(field);
    if (type === "combo") out.editable = (flags & EDIT) !== 0;
    else out.multiSelect = (flags & MULTI_SELECT) !== 0;
    out.sort = (flags & SORT) !== 0;
  }
  if (type === "checkbox" || type === "radio") {
    out.value = valueOfState(field, text(field.getInheritable("V")) ?? "Off");
    out.on = shown !== undefined && shown !== "Off";
    out.checkStyle = checkStyleOf(text(widget.get("MK", "CA")), type === "radio");
    out.exportValue = valueOfState(field, onState(widget));
    out.checkedByDefault = text(field.getInheritable("DV")) === onState(widget);
  }
  if (type === "button") {
    out.caption = text(widget.get("MK", "CA")) ?? "";
    out.action = readAction(widget, pageNumber);
  }
  return out;
}

/** The widgets of a page in the order the tab key visits them, and what the page says that order is. */
function ordered(page: Obj, geometry?: Geometry): { order: TabOrder; widgets: Obj[] } {
  const widgets = widgetsOn(page);
  const tabs = text(page.get("Tabs"));
  const order: TabOrder = tabs === "R" ? "rows" : tabs === "C" ? "columns" : "manual";
  if (order === "manual" || widgets.length < 2) return { order, widgets };
  const geo = geometry ?? geometryOf(page);
  // Rows run across the page as shown and are taken from the top; columns run down it and are taken from the left.
  const [along, across] = order === "rows" ? [0, 1] : [1, 0];
  const placed = widgets.map((widget) => ({ widget, rect: pageRect(geo, widget) })).sort((a, b) => a.rect[across] - b.rect[across]);
  const lines: (typeof placed)[] = [];
  for (const item of placed) {
    const line = lines[lines.length - 1];
    // Fields are on one line when the middle of one lies within the extent of the line's first.
    const middle = (item.rect[across] + item.rect[across + 2]) / 2;
    if (line && middle >= line[0].rect[across] && middle <= line[0].rect[across + 2]) line.push(item);
    else lines.push([item]);
  }
  return { order, widgets: lines.flatMap((line) => line.sort((a, b) => a.rect[along] - b.rect[along])).map((item) => item.widget) };
}

function pageNumbers(doc: Doc): () => Map<number, number> {
  let all: Map<number, number> | null = null;
  return () => {
    if (!all) {
      all = new Map();
      for (let i = doc.countPages() - 1; i >= 0; i--) all.set(numberOf(doc.findPage(i)), i);
    }
    return all;
  };
}

/** Every field widget on a page, in tab order, with everything that can be set about it. */
export function formFields(doc: Doc, page: number): FormField[] {
  const object = checkPage(doc, page);
  const geo = geometryOf(object);
  const numbers = pageNumbers(doc);
  const found: FormField[] = [];
  for (const widget of ordered(object, geo).widgets) {
    const field = readField(doc, geo, widget, found.length, numbers);
    if (field) found.push(field);
  }
  return found;
}

/** Every field widget in the document, by page and then tab order. No page is loaded. */
export function allFields(doc: Doc): FieldSummary[] {
  const found: FieldSummary[] = [];
  if (!acroForm(doc)) return found;
  const count = doc.countPages();
  for (let page = 0; page < count; page++) {
    const object = doc.findPage(page);
    const annots = object.get("Annots");
    if (!annots.isArray() || !annots.length) continue;
    let tabIndex = 0;
    for (const widget of ordered(object).widgets) {
      const field = fieldOf(widget);
      const type = typeOf(field);
      if (!type) continue;
      found.push({ page, id: numberOf(widget), name: nameOf(field), type, tabIndex: tabIndex++, calculated: !field.get("AA", "C").isNull() });
    }
  }
  return found;
}

// ---- Checking what was asked for -------------------------------------------

const isColor = (c: unknown) => Array.isArray(c) && c.length === 3 && c.every((v) => typeof v === "number" && v >= 0 && v <= 1);
const oneOf = (value: unknown, allowed: readonly unknown[]) => allowed.includes(value);

function checkExport(value: string): void {
  need(typeof value === "string" && value !== "" && value !== "Off" && !/\p{Cc}/u.test(value), "An export value cannot be empty or \"Off\".");
  // A PDF name can be 127 bytes long.
  need(encodeURIComponent(value).replace(/%../g, "x").length <= 127, "That export value is too long.");
}

function checkAddress(uri: string): string {
  const address = String(uri).trim();
  need(/^(?:https?:\/\/[^/?#]|mailto:.)/i.test(address) && !/\p{Cc}/u.test(address), "A button can open only web and mail addresses.");
  return address.replace(/[^\x21-\x7e]+/g, (run) => encodeURIComponent(run));
}

/** Throws unless everything asked can be set on a field of this type. */
function checkProps(doc: Doc, type: FieldType, p: Partial<FieldProps>): void {
  if (p.tooltip !== undefined) need(typeof p.tooltip === "string", "A tooltip must be text.");
  if (p.visibility !== undefined) need(oneOf(p.visibility, ["visible", "hidden", "no-print", "print-only"]), "Select if the program shows and prints the field.");
  if (p.rotation !== undefined) need(oneOf(p.rotation, [0, 90, 180, 270]), "You can rotate a field by 0, 90, 180 or 270 degrees.");
  if (p.borderColor !== undefined) need(p.borderColor === null || isColor(p.borderColor), "Color values must be between 0 and 1");
  if (p.fillColor !== undefined) need(p.fillColor === null || isColor(p.fillColor), "Color values must be between 0 and 1");
  if (p.textColor !== undefined) need(isColor(p.textColor), "Color values must be between 0 and 1");
  if (p.borderWidth !== undefined) need(typeof p.borderWidth === "number" && p.borderWidth >= 0 && p.borderWidth <= 50, "The border width must be between 0 and 50 pt");
  if (p.borderStyle !== undefined) need(Object.hasOwn(STYLE_NAME, p.borderStyle), "Select a solid, dashed, beveled, inset or underline border");
  if (p.textFont !== undefined) need(Object.hasOwn(FONT_KEY, p.textFont), "Select a sans, serif or mono font");
  if (p.textSize !== undefined) need(typeof p.textSize === "number" && p.textSize >= 0 && p.textSize <= 300, "The text size must be from 0 to 300 pt. The value 0 fits the text to the field.");
  if (type === "text") {
    if (p.align !== undefined) need(oneOf(p.align, ["left", "center", "right"]), "Select left, center or right");
    if (p.maxLength !== undefined) need(Number.isInteger(p.maxLength) && p.maxLength >= 0, "The character limit must be a whole number. The value 0 means no limit.");
  }
  if (type === "text" || type === "combo" || type === "list") {
    if (p.defaultValue !== undefined) need(typeof p.defaultValue === "string", "A default value must be text.");
  }
  if ((type === "combo" || type === "list") && p.options !== undefined) {
    need(Array.isArray(p.options) && p.options.every((o) => o && typeof o.label === "string" && typeof o.value === "string"), "Each item must have a label and a value.");
  }
  if (type === "checkbox" || type === "radio") {
    if (p.checkStyle !== undefined) need(Object.hasOwn(MARKS, p.checkStyle), "Select a check mark, circle, cross, diamond, square or star");
    if (p.exportValue !== undefined) checkExport(p.exportValue);
  }
  if (type === "button") {
    if (p.caption !== undefined) {
      need(typeof p.caption === "string" && !/\p{Cc}/u.test(p.caption), "A caption must be one line of text.");
      encode(p.caption, "Helv");
    }
    const action = p.action;
    if (action !== undefined) {
      need(oneOf(action?.kind, ["none", "reset", "print", "uri", "page", "custom"]), "Select an action for the button.");
      if (action.kind === "uri") checkAddress(action.uri);
      if (action.kind === "page") need(Number.isInteger(action.page) && action.page >= 0 && action.page < doc.countPages(), "Page " + action.page + " is out of range");
      if (action.kind === "custom") need(typeof action.script === "string", "A script must be text.");
    }
  }
}

// ---- Changing --------------------------------------------------------------

function setFlag(field: Obj, bit: number, on: boolean | undefined): void {
  if (on === undefined) return;
  const now = wholeAt(field.getInheritable("Ff"));
  const next = on ? now | bit : now & ~bit;
  if (next !== now || field.get("Ff").isNull()) field.put("Ff", next);
}

function writeAction(doc: Doc, widget: Obj, action: NonNullable<FieldProps["action"]>): void {
  if (action.kind === "none") {
    if (!widget.get("A").isNull()) widget.delete("A");
    return;
  }
  const made = doc.newDictionary();
  if (action.kind === "reset") made.put("S", doc.newName("ResetForm"));
  else if (action.kind === "print") {
    made.put("S", doc.newName("Named"));
    made.put("N", doc.newName("Print"));
  } else if (action.kind === "uri") {
    made.put("S", doc.newName("URI"));
    made.put("URI", doc.newString(checkAddress(action.uri)));
  } else if (action.kind === "page") {
    const target = doc.newArray();
    target.push(doc.findPage(action.page));
    target.push(doc.newName("Fit"));
    made.put("S", doc.newName("GoTo"));
    made.put("D", target);
  } else {
    made.put("S", doc.newName("JavaScript"));
    made.put("JS", doc.newString(action.script));
  }
  widget.put("A", made);
}

/** Give a check box or radio button another on state, keeping it on, and the default, where it was. */
function setExport(doc: Doc, field: Obj, widget: Obj, value: string): void {
  const old = onState(widget);
  const named = field.getInheritable("Opt");
  if (named.isArray() && /^\d+$/.test(old) && Number(old) < named.length) {
    // The states are numbered and the values kept apart, as Acrobat does for values a name cannot hold.
    named.put(Number(old), doc.newString(value));
    return;
  }
  if (old === value) return;
  // Others of the field may share the old value: the field's own entries follow only when none does.
  const shared = widgetsOf(field).some((w) => !sameObject(w, widget) && onState(w) === old);
  pendingStates.set(numberOf(widget), value);
  if (text(widget.get("AS")) === old) widget.put("AS", doc.newName(value));
  if (shared) return;
  for (const key of ["V", "DV"]) if (text(field.getInheritable(key)) === old) field.put(key, doc.newName(value));
}

/** Keys of FieldProps that are a widget's own when several widgets share a field. */
const WIDGET_KEYS: string[] = [
  "visibility", "rotation", "borderColor", "borderWidth", "borderStyle", "fillColor", "textFont", "textSize", "textColor",
  "align", "checkStyle", "exportValue", "caption", "action",
];

/**
 * Write settings into a widget and its field. Name and bounds are not dealt
 * with here, and everything must have been checked.
 */
function apply(doc: Doc, widget: Obj, type: FieldType, p: Partial<FieldProps>, pageTurn: number, scripts?: ScriptChanges): void {
  const field = fieldOf(widget);
  if (p.tooltip !== undefined) setOrDelete(field, "TU", p.tooltip === "" ? null : doc.newString(p.tooltip));
  setFlag(field, REQUIRED, p.required);
  setFlag(field, READ_ONLY, p.readOnly);
  if (p.visibility !== undefined) {
    const kept = wholeAt(widget.get("F")) & ~(HIDDEN | PRINT | NO_VIEW);
    widget.put("F", kept | { visible: PRINT, hidden: HIDDEN, "no-print": 0, "print-only": PRINT | NO_VIEW }[p.visibility]);
  }
  if (p.rotation !== undefined) {
    const quarter = (pageTurn * 90 + p.rotation) % 360;
    if (quarter) dictAt(doc, widget, "MK").put("R", quarter);
    else if (!widget.get("MK", "R").isNull()) widget.get("MK").delete("R");
  }
  if (p.borderColor !== undefined) setOrDelete(dictAt(doc, widget, "MK"), "BC", p.borderColor);
  if (p.fillColor !== undefined) setOrDelete(dictAt(doc, widget, "MK"), "BG", p.fillColor);
  if (p.borderWidth !== undefined || p.borderStyle !== undefined) {
    const style = p.borderStyle ?? styleOf(text(widget.get("BS", "S")));
    const made = doc.newDictionary();
    made.put("W", p.borderWidth ?? borderWidthOf(widget));
    made.put("S", doc.newName(STYLE_NAME[style]));
    if (style === "dashed") made.put("D", [3]);
    widget.put("BS", made);
    if (!widget.get("Border").isNull()) widget.delete("Border");
  }
  if (p.textFont !== undefined || p.textSize !== undefined || p.textColor !== undefined || widget.get("DA").isNull()) {
    const look = textLook(doc, widget);
    if (p.textFont !== undefined) look.font = FONT_KEY[p.textFont];
    if (type === "checkbox" || type === "radio") look.font = "ZaDb";
    if (p.textSize !== undefined) look.size = p.textSize;
    if (p.textColor !== undefined) look.color = p.textColor;
    if (Object.hasOwn(FONTS, look.font)) formFont(doc, look.font);
    widget.put("DA", doc.newString(writeDA(look)));
  }

  if (type === "text") {
    if (p.align !== undefined) widget.put("Q", { left: 0, center: 1, right: 2 }[p.align]);
    setFlag(field, MULTILINE, p.multiline);
    setFlag(field, PASSWORD, p.password);
    setFlag(field, COMB, p.comb);
    if (p.scroll !== undefined) setFlag(field, DO_NOT_SCROLL, !p.scroll);
    if (p.maxLength !== undefined) setOrDelete(field, "MaxLen", p.maxLength || null);
  }
  if (type === "text" || type === "combo" || type === "list") {
    if (p.defaultValue !== undefined) setOrDelete(field, "DV", p.defaultValue === "" ? null : doc.newString(p.defaultValue));
  }
  if (type === "combo" || type === "list") {
    if (type === "combo") setFlag(field, EDIT, p.editable);
    else setFlag(field, MULTI_SELECT, p.multiSelect);
    setFlag(field, SORT, p.sort);
    const sorted = (wholeAt(field.getInheritable("Ff")) & SORT) !== 0;
    if (p.options !== undefined || (p.sort && sorted)) {
      const options = [...(p.options ?? readOptions(field))];
      if (sorted) options.sort((a, b) => a.label.localeCompare(b.label));
      const written = doc.newArray();
      for (const option of options) {
        if (option.label === option.value) written.push(doc.newString(option.value));
        else {
          const pair = doc.newArray();
          pair.push(doc.newString(option.value));
          pair.push(doc.newString(option.label));
          written.push(pair);
        }
      }
      field.put("Opt", written);
    }
  }
  if (type === "checkbox" || type === "radio") {
    if (p.checkStyle !== undefined) dictAt(doc, widget, "MK").put("CA", doc.newString(MARKS[p.checkStyle][0]));
    if (p.exportValue !== undefined) setExport(doc, field, widget, p.exportValue);
    if (p.checkedByDefault !== undefined) {
      const state = onState(widget);
      if (p.checkedByDefault) field.put("DV", doc.newName(state));
      else if (text(field.getInheritable("DV")) === state) field.put("DV", doc.newName("Off"));
    }
  }
  if (type === "button") {
    if (p.caption !== undefined) setOrDelete(dictAt(doc, widget, "MK"), "CA", p.caption === "" ? null : doc.newString(p.caption));
    if (p.action !== undefined) writeAction(doc, widget, p.action);
  }
  if (scripts) {
    writeScripts(doc, field, scripts);
    if (p.calculation !== undefined) setCalculated(doc, field, p.calculation.kind !== "none");
  }
}

/** The scripts a patch asks for, for the types that have them. */
function scriptsOf(type: FieldType, patch: Partial<FieldProps>): ScriptChanges | undefined {
  if (type !== "text" && type !== "combo") return undefined;
  const spec: ScriptSpec = {};
  if (patch.format !== undefined) spec.format = patch.format;
  if (patch.validation !== undefined) spec.validation = patch.validation;
  if (patch.calculation !== undefined) spec.calculation = patch.calculation;
  return Object.keys(spec).length ? scriptsFor(spec) : undefined;
}

const BASE_NAME: Record<FieldType, string> = {
  text: "Text",
  checkbox: "Check Box",
  radio: "Group",
  combo: "Dropdown",
  list: "List Box",
  button: "Button",
  signature: "Signature",
};

const FIELD_TYPE: Record<FieldType, [string, number]> = {
  text: ["Tx", 0],
  checkbox: ["Btn", 0],
  radio: ["Btn", RADIO | NO_TOGGLE_TO_OFF],
  combo: ["Ch", COMBO],
  list: ["Ch", 0],
  button: ["Btn", PUSHBUTTON],
  signature: ["Sig", 0],
};

/** What a new field has when nothing else is asked. */
function defaults(type: FieldType): Partial<FieldProps> {
  const button = type === "button";
  const mark = type === "checkbox" || type === "radio";
  return {
    visibility: "visible",
    rotation: 0,
    borderColor: [0, 0, 0],
    borderWidth: 1,
    borderStyle: button ? "beveled" : "solid",
    fillColor: button ? [0.75, 0.75, 0.75] : null,
    textFont: "sans",
    textSize: mark ? 0 : 12,
    textColor: [0, 0, 0],
    ...(mark ? { checkStyle: type === "radio" ? "circle" : "check" } : {}),
    ...(button ? { caption: "Button" } : {}),
  };
}

interface Planned {
  item: NewField;
  name: string;
  props: Partial<FieldProps>;
  /** The on state, for check boxes and radio buttons. */
  state?: string;
  scripts?: ScriptChanges;
}

/**
 * Add fields to a page, and return their widgets' ids in the order given.
 *
 * A field with no name is given one: Text1, Check Box1, Group1 (radio
 * buttons), Dropdown1, List Box1, Button1, Signature1, with the first number
 * not in use. A dotted name puts the field in a hierarchy. A radio button
 * named as an existing group joins it, told apart by its export value (made
 * up as Choice1, Choice2, … when not given). Any other field named as an
 * existing field of its type becomes one more widget of that field, sharing
 * its value; of another type, that is an error.
 */
export function addFields(doc: Doc, page: number, newFields: NewField[]): number[] {
  const pageObject = checkPage(doc, page);
  const geo = geometryOf(pageObject);
  const names = namesIn(doc);
  /** Names this call will make, with their types, and the groups they will be in. */
  const coming = new Map<string, FieldType>();
  const comingGroups = new Set<string>();
  /** The on states in each radio group, with those to come. */
  const states = new Map<string, Set<string>>();
  const taken = (name: string) => names.has(name) || coming.has(name) || comingGroups.has(name);
  const lastNumber = new Map<FieldType, number>();

  const plan: Planned[] = newFields.map((item) => {
    need(Object.hasOwn(FIELD_TYPE, item.type), "That is not a kind of field.");
    checkBounds(item.bounds);
    const given: Partial<FieldProps> = { ...(item.props ?? {}) };
    delete given.bounds;
    checkProps(doc, item.type, given);
    let name: string;
    if (given.name !== undefined && given.name !== "") name = cleanName(given.name);
    else {
      // Names only get taken as this goes on, so the search can go on from where the last one ended.
      let n = lastNumber.get(item.type) ?? 1;
      while (taken(BASE_NAME[item.type] + n)) n++;
      lastNumber.set(item.type, n);
      name = BASE_NAME[item.type] + n;
    }
    const existing = names.get(name);
    const quoted = JSON.stringify(name);
    need(!existing?.group && !comingGroups.has(name), quoted + " is a group of fields. A field cannot have that name.");
    const type = existing ? existing.type : coming.get(name);
    need(type === undefined || type === item.type, "There is already a field named " + quoted + " of another kind.");
    need(type === undefined || item.type !== "signature", "A signature field can be in one place only. " + quoted + " is already on a page.");
    for (const prefix of prefixes(name)) {
      const above = names.get(prefix);
      need((!above || above.group) && !coming.has(prefix), JSON.stringify(prefix) + " is a field. It cannot contain other fields.");
    }
    const joins = type !== undefined;
    coming.set(name, item.type);
    for (const prefix of prefixes(name)) comingGroups.add(prefix);

    const planned: Planned = { item, name, props: given };
    if (item.type === "radio" || item.type === "checkbox") {
      let used = states.get(name);
      if (!used) {
        used = new Set(existing && item.type === "radio" ? widgetsOf(existing.node).map(onState) : []);
        states.set(name, used);
      }
      if (given.exportValue !== undefined) planned.state = given.exportValue;
      else if (item.type === "checkbox") planned.state = "Yes";
      else {
        let n = 1;
        while (used.has("Choice" + n)) n++;
        planned.state = "Choice" + n;
      }
      used.add(planned.state);
    }
    if (joins) {
      // A widget of an existing field takes the field's own settings.
      const radio = item.type === "radio";
      for (const key of Object.keys(given) as (keyof FieldProps)[]) {
        if (!WIDGET_KEYS.includes(key) && !(radio && key === "checkedByDefault")) delete given[key];
      }
    } else planned.scripts = scriptsOf(item.type, given);
    planned.props = { ...defaults(item.type), ...given };
    delete planned.props.name;
    delete planned.props.exportValue;
    return planned;
  });
  if (!plan.length) return [];

  const form = acroForm(doc, true);
  if (!pageObject.get("Annots").isArray()) pageObject.put("Annots", doc.newArray());
  const annots = pageObject.get("Annots");
  const fields = new Map<string, Obj>();
  const made: Obj[] = [];
  try {
    for (const { item, name, props, state, scripts } of plan) {
      const { type } = item;
      const dict = doc.newDictionary();
      dict.put("Type", doc.newName("Annot"));
      dict.put("Subtype", doc.newName("Widget"));
      dict.put("Rect", pdfRect(geo, item.bounds));
      dict.put("P", pageObject);
      dict.put("F", PRINT);
      const widget = doc.addObject(dict);
      let field = fields.get(name) ?? names.get(name)?.node;
      const fresh = !field;
      if (field && !field.get("Kids").isArray()) field = split(doc, field);
      if (!field && type === "radio") {
        const group = doc.newDictionary();
        group.put("Kids", doc.newArray());
        field = doc.addObject(group);
      }
      if (field) {
        widget.put("Parent", field);
        field.get("Kids").push(widget);
      } else field = widget;
      if (fresh) {
        field.put("FT", doc.newName(FIELD_TYPE[type][0]));
        if (FIELD_TYPE[type][1]) field.put("Ff", FIELD_TYPE[type][1]);
        attach(doc, name, field);
      }
      fields.set(name, field);

      if (state !== undefined) {
        pendingStates.set(numberOf(widget), state);
        widget.put("AS", doc.newName("Off"));
        if (fresh) field.put("V", doc.newName("Off"));
      }
      apply(doc, widget, type, props, geo.turn, scripts);
      if (state !== undefined) {
        const value = text(field.getInheritable("V"));
        if (props.checkedByDefault && value === "Off") field.put("V", doc.newName(state));
        if (text(field.getInheritable("V")) === state) widget.put("AS", doc.newName(state));
      }
      if (fresh && props.defaultValue && (type === "text" || type === "combo" || type === "list")) field.put("V", doc.newString(props.defaultValue));
      if (type === "signature") form.put("SigFlags", wholeAt(form.get("SigFlags")) | 1);
      annots.push(widget);
      made.push(widget);
    }
    redraw(doc, made, () => page);
  } finally {
    pendingStates.clear();
  }
  settleAppearances(doc);
  return made.map(numberOf);
}

/**
 * Change any of a field's settings. A new name moves the field in the
 * hierarchy, with every widget that shares it (a radio button's whole group).
 * Settings of the field (tooltip, flags, options, default, scripts) change
 * for all its widgets; the look, bounds, export value and action are the one
 * widget's. Every widget of the field is drawn again.
 */
export function updateField(doc: Doc, page: number, id: number, patch: Partial<FieldProps>): void {
  const { pageObject, widget } = findWidget(doc, page, id);
  const field = fieldOf(widget);
  const type = typeOf(field);
  need(type !== null, "You cannot change that kind of field.");
  const geo = geometryOf(pageObject);
  if (patch.bounds !== undefined) checkBounds(patch.bounds);
  checkProps(doc, type, patch);

  let rename: string | null = null;
  if (patch.name !== undefined) {
    const name = cleanName(patch.name);
    if (name !== nameOf(field)) {
      const names = namesIn(doc);
      need(!names.has(name), "There is already a field named " + JSON.stringify(name) + ".");
      for (const prefix of prefixes(name)) {
        const above = names.get(prefix);
        need(!above || above.group || sameObject(above.node, field), JSON.stringify(prefix) + " is a field. It cannot contain other fields.");
      }
      rename = name;
    }
  }
  const scripts = scriptsOf(type, patch);

  try {
    if (rename !== null) {
      // What it had from the groups above it has to go with it.
      for (const key of ["FT", "Ff", "V", "DV", "DA", "Q"]) {
        const value = field.getInheritable(key);
        if (field.get(key).isNull() && !value.isNull()) field.put(key, value);
      }
      detach(doc, field);
      attach(doc, rename, field);
    }
    if (patch.bounds !== undefined) widget.put("Rect", pdfRect(geo, patch.bounds));
    apply(doc, widget, type, patch, geo.turn, scripts);
    redraw(doc, widgetsOf(field), pageFinder(doc, { object: pageObject, index: page }));
  } finally {
    pendingStates.clear();
  }
  settleAppearances(doc);
}

/**
 * Remove widgets from a page and from the field tree. A field that has lost
 * its last widget goes too, with any group it leaves empty, and leaves the
 * calculation order.
 */
export function deleteFields(doc: Doc, page: number, ids: number[]): void {
  const pageObject = checkPage(doc, page);
  const on = widgetsOn(pageObject);
  const widgets = [...new Set(ids)].map((id) => {
    const widget = on.find((w) => numberOf(w) === id);
    if (!widget) throw new Error(GONE);
    return widget;
  });
  const annots = pageObject.get("Annots");
  for (const widget of widgets) {
    removeFrom(annots, widget);
    const field = fieldOf(widget);
    if (sameObject(field, widget)) {
      detach(doc, field);
      setCalculated(doc, field, false);
      continue;
    }
    if (!field.isDictionary() || !field.get("Kids").isArray()) continue;
    const state = onState(widget);
    removeFrom(field.get("Kids"), widget);
    const left = widgetsOf(field);
    if (!left.length) {
      detach(doc, field);
      setCalculated(doc, field, false);
    } else if (text(field.getInheritable("FT")) === "Btn" && !left.some((w) => onState(w) === state)) {
      // The value it stood for can no longer be chosen.
      for (const key of ["V", "DV"]) if (text(field.get(key)) === state) field.put(key, doc.newName("Off"));
    }
  }
}

/**
 * Put copies of a field on other pages, at the same place, and return the
 * new widgets' ids in the order of the pages given. Each copy is a field of
 * its own, named as the original with "_" and the page's number after it (and
 * a further number where that name is taken), holding the default value. With
 * the sameName option the copies are more widgets of the same field instead,
 * sharing its value. A signature field cannot be copied.
 */
export function duplicateField(doc: Doc, page: number, id: number, toPages: number[], options: { sameName?: boolean } = {}): number[] {
  const { pageObject, widget } = findWidget(doc, page, id);
  const source = readField(doc, geometryOf(pageObject), widget, 0, pageNumbers(doc));
  need(source !== null, "You cannot copy that kind of field.");
  need(source.type !== "signature", "You cannot copy a signature field.");
  const pages = [...new Set(toPages)];
  for (const to of pages) {
    checkPage(doc, to);
    need(to !== page, "The field is already on that page.");
  }
  const { id: _id, type, tabIndex: _tab, value: _value, on: _on, bounds, name, format: _f, validation: _v, calculation: _c, ...props } = source;
  const names = namesIn(doc);
  const field = fieldOf(widget);
  const made: number[] = [];
  for (const to of pages) {
    let copyName = name;
    if (!options.sameName) {
      copyName = name + "_" + (to + 1);
      for (let n = 2; names.has(copyName); n++) copyName = name + "_" + (to + 1) + "_" + n;
      names.set(copyName, { node: field, group: false, type });
    }
    const [copy] = addFields(doc, to, [{ type, bounds, props: { ...props, name: copyName } }]);
    made.push(copy);
    if (options.sameName) continue;
    // Its scripts go with it as they are, whoever wrote them.
    const copied = fieldOf(findWidget(doc, to, copy).widget);
    const actions = field.get("AA");
    for (const key of Object.values(SCRIPT_KEYS)) {
      if (actions.isDictionary() && !actions.get(key).isNull()) dictAt(doc, copied, "AA").put(key, actions.get(key));
    }
    if (!copied.get("AA", "C").isNull()) setCalculated(doc, copied, true);
  }
  return made;
}

// ---- Tab order -------------------------------------------------------------

/** How the tab key moves through a page's fields, and their ids in that order. */
export function tabOrder(doc: Doc, page: number): { order: TabOrder; ids: number[] } {
  const { order, widgets } = ordered(checkPage(doc, page));
  return { order, ids: widgets.filter((w) => typeOf(fieldOf(w)) !== null).map(numberOf) };
}

/**
 * Set a page's tab order. For "manual", the ids give the order: the widgets
 * named come first, in that order, and any not named follow as they were.
 * Other annotations keep their places in the page's list.
 */
export function setTabOrder(doc: Doc, page: number, order: TabOrder, ids?: number[]): void {
  const pageObject = checkPage(doc, page);
  need(oneOf(order, ["rows", "columns", "manual"]), "Select rows, columns or a manual order.");
  if (order !== "manual") {
    pageObject.put("Tabs", doc.newName(order === "rows" ? "R" : "C"));
    return;
  }
  const annots = pageObject.get("Annots");
  const widgets = widgetsOn(pageObject);
  if (ids) {
    need(new Set(ids).size === ids.length, "A field can be in the order only one time.");
    const first = ids.map((id) => {
      const widget = widgets.find((w) => numberOf(w) === id);
      if (!widget) throw new Error(GONE);
      return widget;
    });
    const next = [...first, ...widgets.filter((w) => !ids.includes(numberOf(w)))];
    const slots = new Set(widgets.map(numberOf));
    let k = 0;
    for (let i = 0; i < annots.length; i++) if (slots.has(numberOf(annots.get(i)))) annots.put(i, next[k++]);
  }
  pageObject.put("Tabs", doc.newName("A"));
}
