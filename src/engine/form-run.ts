/// Formats, validation and calculation of form fields, applied to an open
/// document. What the scripts in a field's /AA mean is worked out in
/// form-script.ts; nothing here or there runs a script. This module finds the
/// scripts, works the calculated fields out, and makes fields show their
/// formatted text.
///
/// Filling a field in is three steps, which the caller orders:
///
///   checkBeforeSet(doc, name, value)   throws when the field will not take it
///   (the value is set the usual way, through the MuPDF widget)
///   afterChange(doc, [name])           works out the calculated fields
///   applyFormat(doc, name)             makes the field show its formatted text
///
/// How a field shows text other than its value. MuPDF draws a text field's
/// appearance from its /V. To show "$1,234.50" for a /V of 1234.5, the
/// formatted text is set as the value through the widget, the widget is
/// updated so that MuPDF lays the text out (font, size, alignment, comb,
/// border, rotation all as for any field), and then the typed value is put
/// back into /V in the dictionary. Putting an entry into the dictionary does
/// not mark the widget to be drawn again, so the picture stays: through
/// further update() calls, through saving and through opening the file again
/// (test/form-run.test.ts holds this down). Anything that does mark the widget
/// to be drawn again (setting its value, moving it, changing its looks) makes
/// MuPDF draw /V as it is, so applyFormat has to be called after it.
///
/// The functions change the document directly; making a change one undo step
/// is the caller's business, as is calling them inside an operation when the
/// document keeps a journal.
import type * as MuPDF from "mupdf";
import { checkValue, evaluate, fieldsUsed, formatValue, order, readScripts, writeScripts } from "./form-script";
import { INVALID_VALUE } from "./form-types";
import { customScripts } from "./scripts-hooks";
import type { FieldCalculation, FieldFormat, FieldValidation } from "./form-types";

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;

const str = (o: Obj): string | undefined => (o.isString() ? o.asString() : o.isName() ? o.asName() : undefined);
const items = (o: Obj): Obj[] => (o.isArray() ? Array.from({ length: o.length }, (_, i) => o.get(i)) : []);
const objectNumber = (o: Obj) => (o.isIndirect() ? o.asIndirect() : 0);

/** Text kept in a stream: UTF-16 or UTF-8 when it says so at its start, otherwise one byte to a character. */
function streamText(o: Obj): string {
  const buffer = o.readStream();
  const bytes = buffer.asUint8Array().slice();
  buffer.destroy();
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder().decode(bytes.subarray(3));
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return out;
}

// ---------------------------------------------------------------------------
// Finding fields
// ---------------------------------------------------------------------------

interface Field {
  /** The full name, parts joined by dots. */
  name: string;
  /** The field's own dictionary: the one with its /V and /AA. */
  node: Obj;
  /** Its widgets: its kids, or itself when field and widget are one dictionary. */
  widgets: Obj[];
  /** /FT: Tx, Ch, Btn or Sig. */
  type: string;
}

const MAX_DEPTH = 32;

/** A node that is a field with a value, as opposed to a group of fields: one with no named kids. */
function asField(node: Obj, name: string): Field | undefined {
  const kids = items(node.get("Kids"));
  const type = str(node.getInheritable("FT")) ?? "";
  return name && type ? { name, node, widgets: kids.length ? kids : [node], type } : undefined;
}

/** Every field with a value, in the order of the field tree; `under` keeps to one name and the names below it. */
function fields(d: Doc, under?: string): Field[] {
  const out: Field[] = [];
  const seen = new Set<number>();
  const walk = (node: Obj, prefix: string, depth: number) => {
    const number = objectNumber(node);
    if (depth > MAX_DEPTH || !node.isDictionary() || (number && seen.has(number))) return;
    seen.add(number);
    const part = str(node.get("T"));
    const name = part === undefined ? prefix : prefix ? prefix + "." + part : part;
    // A name that is neither the one wanted, nor above it, nor below it, leads nowhere.
    if (under !== undefined && name && name !== under && !under.startsWith(name + ".") && !name.startsWith(under + ".")) return;
    const named = items(node.get("Kids")).filter((k) => k.isDictionary() && !k.get("T").isNull());
    if (named.length) {
      for (const kid of named) walk(kid, name, depth + 1);
      return;
    }
    const field = asField(node, name);
    if (field) out.push(field);
  };
  for (const node of items(d.getTrailer().get("Root", "AcroForm", "Fields"))) walk(node, "", 0);
  return out;
}

/** The field of this name, or the field that a field's or widget's dictionary belongs to. When two fields have one name, the first. */
function find(d: Doc, field: Obj | string): Field | undefined {
  if (typeof field === "string") return fields(d, field).find((f) => f.name === field);
  if (!field.isDictionary()) return undefined;
  // A widget that is a kid of its field has no name of its own.
  let node = field;
  for (let depth = 0; node.get("T").isNull() && node.get("Parent").isDictionary() && depth < MAX_DEPTH; depth++) node = node.get("Parent");
  const parts: string[] = [];
  let at = node;
  for (let depth = 0; at.isDictionary() && depth < MAX_DEPTH; depth++) {
    const part = str(at.get("T"));
    if (part !== undefined) parts.unshift(part);
    at = at.get("Parent");
  }
  return asField(node, parts.join("."));
}

/** A field's value as text; empty when it has none. */
function valueOf(field: Field): string {
  const value = field.node.getInheritable("V");
  if (value.isArray()) return str(value.get(0)) ?? "";
  if (value.isStream()) return streamText(value);
  return str(value) ?? "";
}

// ---------------------------------------------------------------------------
// A field's scripts
// ---------------------------------------------------------------------------

/** The scripts of a field: the JavaScript of its /AA entries /K, /F, /V and /C. */
export interface FieldScripts {
  keystroke?: string;
  format?: string;
  validate?: string;
  calculate?: string;
}

const KEYS: [keyof FieldScripts, string][] = [
  ["keystroke", "K"],
  ["format", "F"],
  ["validate", "V"],
  ["calculate", "C"],
];

/**
 * The text of a JavaScript action. An action can be followed by others
 * (/Next); their scripts are added on new lines, and one that is not
 * JavaScript adds a comment saying so, so that what comes back is never
 * taken for one of Acrobat's own single calls when more than that happens.
 */
function actionScript(action: Obj): string | undefined {
  if (!action.isDictionary() || str(action.get("S")) !== "JavaScript") return undefined;
  const js = action.get("JS");
  let text = js.isStream() ? streamText(js) : js.isString() ? js.asString() : undefined;
  if (text === undefined) return undefined;
  const todo = [action.get("Next")];
  for (let count = 0; todo.length && count < 16; count++) {
    const next = todo.shift()!;
    if (next.isArray()) todo.unshift(...items(next));
    else if (next.isDictionary()) {
      const more = str(next.get("S")) === "JavaScript" ? next.get("JS") : undefined;
      text += "\n" + (more?.isStream() ? streamText(more) : more?.isString() ? more.asString() : "/* An action that is not JavaScript comes after this script. */");
      todo.unshift(next.get("Next"));
    }
  }
  return text;
}

function scriptsOf(field: Field): FieldScripts {
  const out: FieldScripts = {};
  // /AA is not among the entries a field inherits (ISO 32000-1, 12.7.3.1 and
  // table 220): it is read from the field's own dictionary only. A widget
  // that is a kid of its field has been traced to the field already.
  const aa = field.node.get("AA");
  if (!aa.isDictionary()) return out;
  for (const [name, key] of KEYS) {
    const script = actionScript(aa.get(key));
    if (script !== undefined) out[name] = script;
  }
  return out;
}

/**
 * A field's scripts as they are in the file, by the field's full name or by
 * its dictionary (a widget's dictionary does as well). Each is the /JS of a
 * JavaScript action, a string or a stream. Entries that are absent, or are
 * not JavaScript actions, are left out. Nothing is run.
 */
export function fieldScripts(doc: Doc, field: Obj | string): FieldScripts {
  const found = find(doc, field);
  return found ? scriptsOf(found) : {};
}

/** What a field's scripts mean: its format, validation and calculation (see readScripts). All "none" for a field that does not exist. */
export function fieldSettings(doc: Doc, field: Obj | string): { format: FieldFormat; validation: FieldValidation; calculation: FieldCalculation } {
  return readScripts(fieldScripts(doc, field));
}

/**
 * Give a field a format, validation or calculation, written as Acrobat
 * writes them (see writeScripts); parts left out of `spec` stay as they
 * are. A script that is already there with the same text is not touched, so
 * a custom script read with fieldSettings and written back stays byte for
 * byte. A field given a calculation is added to the end of the document's
 * calculation order (/AcroForm /CO) when it is not in it, and one whose
 * calculation is taken away is taken out of it. The field's picture is not
 * redrawn: call afterChange and applyFormat.
 */
export function setFieldScripts(
  doc: Doc,
  field: Obj | string,
  spec: { format?: FieldFormat; validation?: FieldValidation; calculation?: FieldCalculation },
): void {
  const found = find(doc, field);
  if (!found) throw new Error("That form field no longer exists");
  const { node } = found;
  const scripts = writeScripts(spec);
  const now = scriptsOf(found);
  for (const [name, key] of KEYS) {
    const script = scripts[name];
    if (script === undefined || script === now[name]) continue;
    if (script === null) {
      if (node.get("AA").isDictionary()) node.get("AA").delete(key);
      continue;
    }
    if (!node.get("AA").isDictionary()) node.put("AA", doc.newDictionary());
    const action = doc.newDictionary();
    action.put("S", doc.newName("JavaScript"));
    action.put("JS", doc.newString(script));
    node.get("AA").put(key, action);
  }
  let left = 0;
  if (node.get("AA").isDictionary()) node.get("AA").forEach(() => left++);
  if (node.get("AA").isDictionary() && !left) node.delete("AA");

  if (!spec.calculation) return;
  const form = doc.getTrailer().get("Root", "AcroForm");
  const number = objectNumber(node);
  if (!form.isDictionary() || !number) return;
  const co = form.get("CO");
  const at = items(co).findIndex((o) => objectNumber(o) === number);
  if (spec.calculation.kind === "none") {
    if (at >= 0) co.delete(at);
    if (co.isArray() && co.length === 0) form.delete("CO");
  } else if (at < 0) {
    if (!co.isArray()) form.put("CO", doc.newArray());
    form.get("CO").push(node);
  }
}

// ---------------------------------------------------------------------------
// Drawing a field
// ---------------------------------------------------------------------------

/** The widgets of the pages looked at so far, kept loaded until close(). */
class Pages {
  private loaded = new Map<number, { page: MuPDF.PDFPage; widgets: Map<number, MuPDF.PDFWidget>; all: MuPDF.PDFWidget[] }>();
  /** Page objects' numbers, and then annotations' numbers, to page indexes; filled when first needed. */
  private pageOf?: Map<number, number>;
  private annotOf?: Map<number, number>;

  constructor(private doc: Doc) {}

  private load(index: number) {
    let entry = this.loaded.get(index);
    if (!entry) {
      const page = this.doc.loadPage(index);
      const all = page.getWidgets();
      entry = { page, all, widgets: new Map(all.map((w) => [objectNumber(w.getObject()), w])) };
      this.loaded.set(index, entry);
    }
    return entry;
  }

  /** The widget MuPDF has for a widget's dictionary; none when it is on no page, or is not an object of its own. */
  widget(object: Obj): MuPDF.PDFWidget | undefined {
    const number = objectNumber(object);
    if (!number) return undefined;
    const count = this.doc.countPages();
    if (!this.pageOf) {
      this.pageOf = new Map();
      for (let i = 0; i < count; i++) this.pageOf.set(objectNumber(this.doc.findPage(i)), i);
    }
    // /P says which page, when it is there and true.
    const said = this.pageOf.get(objectNumber(object.get("P")));
    const there = said === undefined ? undefined : this.load(said).widgets.get(number);
    if (there) return there;
    if (!this.annotOf) {
      this.annotOf = new Map();
      for (let i = 0; i < count; i++) {
        for (const annot of items(this.doc.findPage(i).get("Annots"))) this.annotOf.set(objectNumber(annot), i);
      }
    }
    const index = this.annotOf.get(number);
    return index === undefined ? undefined : this.load(index).widgets.get(number);
  }

  close() {
    for (const { page, all } of this.loaded.values()) {
      for (const widget of all) widget.destroy();
      page.destroy();
    }
    this.loaded.clear();
  }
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

/** A field to draw: its widgets are to show "shown" while its /V is "value". */
interface Drawing {
  field: Field;
  value: string;
  shown: string;
  red: boolean;
}

/**
 * Give fields their values and make their widgets show the texts that go
 * with them. For a text field the shown text is set as the value through
 * the widget, so that MuPDF lays it out, and the value proper is put into
 * the dictionary afterwards; a field of another type, or with no widget on
 * any page, just gets the value.
 *
 * All the texts are set first, then all the widgets are updated, then all
 * the values are put back. That order matters for speed: the first update()
 * after a value was set costs MuPDF time in proportion to the size of the
 * form, so setting and updating field by field takes seconds on a form of a
 * few thousand fields, and this takes milliseconds.
 */
function draw(doc: Doc, pages: Pages, drawings: Drawing[]) {
  const after: (() => void)[] = [];
  const update: MuPDF.PDFWidget[] = [];
  const formDa = str(doc.getTrailer().get("Root", "AcroForm", "DA"));
  try {
    for (const { field, value, shown, red } of drawings) {
      const all = field.widgets.map((w) => pages.widget(w)).filter((w): w is MuPDF.PDFWidget => !!w);
      const text = field.type === "Tx" ? all.filter((w) => w.isText()) : [];
      // Straight into the dictionary: this does not mark the widgets to be drawn again.
      after.push(() => {
        field.node.put("V", doc.newString(value));
        field.node.delete("RV");
      });
      if (text.length) {
        if (red) {
          for (const widget of text) {
            const object = widget.getObject();
            const had = str(object.get("DA"));
            const da = str(object.getInheritable("DA")) ?? formDa ?? "/Helv 0 Tf";
            object.put("DA", doc.newString(inRed(da)));
            after.push(() => (had === undefined ? object.delete("DA") : object.put("DA", doc.newString(had))));
          }
        }
        text[0].setTextValue(shown);
      } else {
        field.node.put("V", doc.newString(value));
      }
      for (const widget of text.length ? text : all) {
        // Setting the flags it already has marks the widget to be drawn again, whatever MuPDF made of the value.
        widget.setFlags(widget.getFlags());
        update.push(widget);
      }
    }
    for (const widget of update) widget.update();
  } finally {
    for (const step of after) step();
  }
}

/** What a text field shows for its value, by its format; null for a custom format, whose field is left as it is. */
function shownFor(field: Field, value: string): { text: string; red: boolean } | null {
  const { format } = readScripts(scriptsOf(field));
  if (format.kind === "custom") return null;
  const shown = formatValue(format, value);
  return { text: shown.text, red: !!shown.red };
}

// ---------------------------------------------------------------------------
// The steps of a change
// ---------------------------------------------------------------------------

/**
 * Say no to a value a field will not take: throws an Error whose message is
 * INVALID_VALUE followed by words for the user, when the field's format or
 * its validation rejects the value. Only Acrobat's own formats and range
 * validation are checked; a custom script is not run and rejects nothing. A
 * field that does not exist is not checked.
 */
export function checkBeforeSet(doc: Doc, name: string, value: string): string {
  const field = find(doc, name);
  if (!field || (field.type !== "Tx" && field.type !== "Ch")) return value;
  // The field's own keystroke and validate scripts, when something is there to run them.
  value = customScripts()?.commit(doc, field.name, value) ?? value;
  if (field.type !== "Tx") return value;
  const { format, validation } = readScripts(scriptsOf(field));
  const message = checkValue(format, validation, value);
  if (message !== null) throw new Error(INVALID_VALUE + message);
  return value;
}

/**
 * Make a text field's widgets show its formatted text, while /V keeps the
 * value as typed. A negative number in a red style is drawn in red. A field
 * without a format is drawn as its value is (which also takes a format's
 * text away once the format is gone); a field with a custom format is left
 * as it is. Call it after anything that makes MuPDF draw the field again.
 */
export function applyFormat(doc: Doc, name: string): void {
  const field = find(doc, name);
  if (!field || field.type !== "Tx") return;
  const value = valueOf(field);
  const shown = shownFor(field, value);
  if (!shown) return;
  const pages = new Pages(doc);
  try {
    draw(doc, pages, [{ field, value, shown: shown.text, red: shown.red }]);
  } finally {
    pages.close();
  }
}

/** applyFormat for every text field that has one of Acrobat's formats: for after data is imported or the form is reset. */
export function formatAll(doc: Doc): void {
  const drawings: Drawing[] = [];
  for (const field of fields(doc)) {
    if (field.type !== "Tx") continue;
    const { format } = readScripts(scriptsOf(field));
    if (format.kind === "none" || format.kind === "custom") continue;
    const value = valueOf(field);
    const shown = formatValue(format, value);
    drawings.push({ field, value, shown: shown.text, red: !!shown.red });
  }
  if (!drawings.length) return;
  const pages = new Pages(doc);
  try {
    draw(doc, pages, drawings);
  } finally {
    pages.close();
  }
}

/**
 * The document's calculated fields in its calculation order (/AcroForm /CO),
 * with what each reads: for cycles() in form-script.ts and for showing the
 * order. A field with a calculation that /CO does not list is not here, and
 * is not worked out, as in Acrobat.
 */
export function calculatedFields(doc: Doc): { name: string; calculation: FieldCalculation; uses: string[] }[] {
  return calculated(doc, fields(doc)).map(({ field, calculation }) => ({ name: field.name, calculation, uses: fieldsUsed(calculation) }));
}

function calculated(doc: Doc, all: Field[]): { field: Field; calculation: FieldCalculation }[] {
  const byNumber = new Map<number, Field>();
  for (const field of all) {
    for (const object of [...field.widgets, field.node]) {
      const number = objectNumber(object);
      if (number && !byNumber.has(number)) byNumber.set(number, field);
    }
  }
  const out: { field: Field; calculation: FieldCalculation }[] = [];
  const seen = new Set<Field>();
  for (const entry of items(doc.getTrailer().get("Root", "AcroForm", "CO"))) {
    const field = byNumber.get(objectNumber(entry));
    if (!field || seen.has(field)) continue;
    seen.add(field);
    const { calculation } = readScripts(scriptsOf(field));
    if (calculation.kind !== "none") out.push({ field, calculation });
  }
  return out;
}

/**
 * Work out the calculated fields after fields have changed. As Acrobat does
 * after any change, every field in the calculation order (/AcroForm /CO) is
 * worked out once, from first to last (see order() in form-script.ts for why
 * that order is kept as it is); `changed` is therefore not needed to decide
 * what to work out, and is there for the caller's own sake. A field whose
 * value comes out different gets its new /V and is drawn again, formatted by
 * its own format. Returns the names of those fields.
 *
 * Only AFSimple_Calculate and simplified field notation are carried out. A
 * field with a custom calculation script keeps the value it has. In a simple
 * calculation the name of a group of fields stands for all the fields in it,
 * and a name that is no field is passed over; in a formula such a name
 * counts as 0. The result is not put to the calculated field's own
 * validation.
 */
export function afterChange(doc: Doc, changed: string[]): { recalculated: string[] } {
  void changed;
  const recalculated: string[] = [];
  if (!items(doc.getTrailer().get("Root", "AcroForm", "CO")).length) return { recalculated };
  const all = fields(doc);
  const byName = new Map<string, Field>();
  for (const field of all) if (!byName.has(field.name)) byName.set(field.name, field);
  const calculations = new Map(calculated(doc, all).map((c) => [c.field.name, c]));
  const names = order([...calculations.values()].map((c) => ({ name: c.field.name, uses: fieldsUsed(c.calculation) })), [...calculations.keys()]);

  const values = new Map<string, string>();
  const read = (name: string): string => {
    let value = values.get(name);
    if (value === undefined) {
      const field = byName.get(name);
      value = field ? valueOf(field) : "";
      values.set(name, value);
    }
    return value;
  };
  /** The fields a name in a simple calculation stands for. */
  const members = (name: string): string[] => (byName.has(name) ? [name] : [...byName.keys()].filter((n) => n.startsWith(name + ".")));

  const custom = customScripts();
  // Worked out first, from the values as they come to be; drawn together afterwards (see draw).
  const drawings: Drawing[] = [];
  for (const name of names) {
    const { field, calculation } = calculations.get(name)!;
    let result: string | null;
    if (calculation.kind === "custom") {
      const ran = custom?.calculate(doc, name, read(name));
      result = ran?.value ?? null;
      // It may have written other fields: they are read afresh.
      if (ran?.wrote) values.clear();
    } else result = evaluate(calculation.kind === "simple" ? { ...calculation, fields: calculation.fields.flatMap(members) } : calculation, read);
    if (result === null || result === read(name)) continue;
    values.set(name, result);
    // A script reads other fields from the document, so the new value goes there at once.
    if (custom) field.node.put("V", doc.newString(result));
    recalculated.push(name);
    const shown = field.type === "Tx" ? shownFor(field, result) : null;
    drawings.push({ field, value: result, shown: shown ? shown.text : result, red: shown ? shown.red : false });
  }
  if (!drawings.length) return { recalculated };
  const pages = new Pages(doc);
  try {
    draw(doc, pages, drawings);
  } finally {
    pages.close();
  }
  return { recalculated };
}
