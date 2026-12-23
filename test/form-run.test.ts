import { describe, expect, it } from "vitest";
import { afterChange, applyFormat, calculatedFields, checkBeforeSet, fieldScripts, fieldSettings, formatAll, setFieldScripts } from "../src/engine/form-run";
import { cycles } from "../src/engine/form-script";
import { INVALID_VALUE } from "../src/engine/form-types";
import { matchesGolden, mupdf, validatePdf } from "./helpers";

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = ReturnType<Doc["newDictionary"]>;

/** Scripts as Acrobat writes them. */
const NUMBER = (currency: string, negative = 0) => ({
  F: "AFNumber_Format(2, 0, " + negative + ', 0, "' + currency + '", true);',
  K: "AFNumber_Keystroke(2, 0, " + negative + ', 0, "' + currency + '", true);',
});
const get = (name: string) => 'AFMakeNumber(getField("' + name + '").value)';
const SUBTOTAL = "/** BVCALC Price * Quantity EVCALC **/\nevent.value=" + get("Price") + "*" + get("Quantity");
const TAX = "/** BVCALC Subtotal * TaxRate EVCALC **/\nevent.value=" + get("Subtotal") + "*" + get("TaxRate");
const TOTAL = 'AFSimple_Calculate("SUM", new Array ("Subtotal", "Tax"));';
const CUSTOM = '// not one of Acrobat\'s own\r\nvar f = this.getField("Price");\r\nevent.value = f.value * 2; app.alert("ran");\r\n';

interface Made {
  doc: Doc;
  /** The field dictionaries by name. */
  at: Record<string, Obj>;
}

/** Builds a form: each call of field() adds a text field below the last. */
function builder(pages = 1) {
  const d = new mupdf.PDFDocument();
  const N = (v: string) => d.newName(v);
  const S = (v: string) => d.newString(v);
  const arr = (...v: (Obj | number)[]) => {
    const a = d.newArray();
    for (const x of v) a.push(typeof x === "number" ? d.newReal(x) : x);
    return a;
  };
  const dict = (entries: Record<string, Obj | number>) => {
    const o = d.newDictionary();
    for (const [k, v] of Object.entries(entries)) o.put(k, typeof v === "number" ? d.newInteger(v) : v);
    return o;
  };
  const pageObjects: Obj[] = [];
  for (let i = 0; i < pages; i++) {
    const page = d.addPage([0, 0, 300, 400], 0, d.newDictionary(), "");
    d.insertPage(-1, page);
    page.put("Annots", d.newArray());
    pageObjects.push(page);
  }
  const fields = d.newArray();
  const co = d.newArray();
  const at: Record<string, Obj> = {};
  const y = pageObjects.map(() => 380);
  /** A JavaScript action, its script a string or, as Acrobat stores long ones, a stream. */
  const action = (script: string, stream = false) => dict({ S: N("JavaScript"), JS: stream ? d.addStream(script, d.newDictionary()) : S(script) });
  const aa = (scripts: Record<string, string>, stream = false) => dict(Object.fromEntries(Object.entries(scripts).map(([k, v]) => [k, action(v, stream)])));
  const widget = (page: number, entries: Record<string, Obj | number>) => {
    y[page] -= 30;
    const w = d.addObject(dict({ Type: N("Annot"), Subtype: N("Widget"), Rect: arr(20, y[page], 220, y[page] + 20), P: pageObjects[page], F: 4, ...entries }));
    pageObjects[page].get("Annots").push(w);
    return w;
  };
  const field = (name: string, scripts: Record<string, string> = {}, more: { value?: string; page?: number; flags?: number; align?: number; stream?: boolean; calculated?: boolean } = {}) => {
    const entries: Record<string, Obj | number> = { FT: N("Tx"), T: S(name), DA: S("/Helv 12 Tf 0 g"), MK: dict({ BC: arr(0.5, 0.5, 0.5) }) };
    if (Object.keys(scripts).length) entries.AA = aa(scripts, more.stream);
    if (more.value !== undefined) entries.V = S(more.value);
    if (more.flags) entries.Ff = more.flags;
    if (more.align) entries.Q = more.align;
    const w = widget(more.page ?? 0, entries);
    fields.push(w);
    if (scripts.C && more.calculated !== false) co.push(w);
    at[name] = w;
    return w;
  };
  const finish = (): Made => {
    const form = dict({ Fields: fields, DA: S("/Helv 0 Tf 0 g"), DR: dict({ Font: dict({ Helv: d.addSimpleFont(new mupdf.Font("Helvetica")) }) }) });
    if (co.length) form.put("CO", co);
    d.getTrailer().get("Root").put("AcroForm", d.addObject(form));
    return { doc: d, at };
  };
  return { d, N, S, arr, dict, aa, widget, field, fields, co, at, finish };
}

/** Price, quantity and tax rate, and three calculated fields, each built on the one before. */
function invoice(coOrder = ["Subtotal", "Tax", "Total"]): Made {
  const b = builder();
  b.field("Price", NUMBER("$"));
  b.field("Quantity", { V: "AFRange_Validate(true, 0, true, 100);" });
  b.field("TaxRate", { F: "AFPercent_Format(1, 0);", K: "AFPercent_Keystroke(1, 0);" });
  b.field("Subtotal", { ...NUMBER("$"), C: SUBTOTAL }, { flags: 1, align: 2, calculated: false });
  b.field("Tax", { ...NUMBER("$"), C: TAX }, { flags: 1, align: 2, calculated: false });
  b.field("Total", { ...NUMBER("$", 3), C: TOTAL }, { flags: 1, align: 2, calculated: false });
  for (const name of coOrder) b.co.push(b.at[name]);
  return b.finish();
}

/** Fill a field in the way the engine does: check, set through the widget, update the page's widgets, then calculate and format. */
function fill(doc: Doc, name: string, value: string): string[] {
  checkBeforeSet(doc, name, value);
  let found = false;
  for (let i = 0; i < doc.countPages() && !found; i++) {
    const page = doc.loadPage(i);
    const widgets = page.getWidgets();
    const widget = widgets.find((w) => w.getName() === name);
    if (widget) {
      widget.setTextValue(value);
      for (const w of widgets) w.update();
      found = true;
    }
    for (const w of widgets) w.destroy();
    page.destroy();
  }
  if (!found) throw new Error("No field " + name);
  const { recalculated } = afterChange(doc, [name]);
  applyFormat(doc, name);
  return recalculated;
}

/** Everything a widget's appearance stream shows as text, and whether it sets a red colour. */
function appearance(widget: Obj): { text: string; red: boolean } {
  const normal = widget.get("AP", "N");
  if (!normal.isStream()) return { text: "", red: false };
  const content = normal.readStream().asString();
  let text = "";
  for (const m of content.matchAll(/\(((?:\\.|[^\\)])*)\)\s*Tj/g)) text += m[1].replace(/\\(.)/g, "$1");
  return { text, red: /(^|\s)1 0 0 rg(\s|$)/.test(content) };
}

const value = (field: Obj) => {
  const v = field.get("V");
  return v.isString() ? v.asString() : v.isNull() ? null : v.toString();
};

/** As the engine does at the start of every edit: update every widget of every page. */
function updateAll(doc: Doc): number {
  let redrawn = 0;
  for (let i = 0; i < doc.countPages(); i++) {
    const page = doc.loadPage(i);
    for (const w of page.getWidgets()) {
      if (w.update()) redrawn++;
      w.destroy();
    }
    page.destroy();
  }
  return redrawn;
}

const save = (doc: Doc, options = "") => doc.saveToBuffer(options).asUint8Array().slice();
const reopen = (bytes: Uint8Array) => mupdf.Document.openDocument(bytes, "application/pdf") as Doc;

/** The fields of a reopened document by name. */
function fieldsOf(doc: Doc): Record<string, Obj> {
  const out: Record<string, Obj> = {};
  const list = doc.getTrailer().get("Root", "AcroForm", "Fields");
  for (let i = 0; i < list.length; i++) out[list.get(i).get("T").asString()] = list.get(i);
  return out;
}

/** The text of a page as drawn, with its form fields. */
function pageText(doc: Doc, index = 0): string {
  const page = doc.loadPage(index);
  const list = page.toDisplayList(true);
  const stext = list.toStructuredText("");
  const text = stext.asText();
  stext.destroy();
  list.destroy();
  page.destroy();
  return text;
}

function render(doc: Doc, index = 0) {
  const page = doc.loadPage(index);
  const pixmap = page.toPixmap([2, 0, 0, 2, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true);
  const rgb = pixmap.getPixels();
  const width = pixmap.getWidth();
  const height = pixmap.getHeight();
  const pixels = new Uint8Array(width * height * 4);
  let red = 0;
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
    pixels[j] = rgb[i];
    pixels[j + 1] = rgb[i + 1];
    pixels[j + 2] = rgb[i + 2];
    pixels[j + 3] = 255;
    if (rgb[i] > 200 && rgb[i + 1] < 60 && rgb[i + 2] < 60) red++;
  }
  pixmap.destroy();
  page.destroy();
  return { width, height, pixels: pixels.buffer as ArrayBuffer, red };
}

describe("a field's scripts", () => {
  it("reads them from strings and from streams, by name or by dictionary", () => {
    const b = builder();
    b.field("price", NUMBER("$"));
    b.field("long", { C: SUBTOTAL, V: "AFRange_Validate(true, 0, true, 100);" }, { stream: true });
    b.field("plain");
    const { doc, at } = b.finish();
    expect(fieldScripts(doc, "price")).toEqual({ format: NUMBER("$").F, keystroke: NUMBER("$").K });
    expect(fieldScripts(doc, at.price)).toEqual({ format: NUMBER("$").F, keystroke: NUMBER("$").K });
    expect(fieldScripts(doc, "long")).toEqual({ calculate: SUBTOTAL, validate: "AFRange_Validate(true, 0, true, 100);" });
    expect(fieldScripts(doc, "plain")).toEqual({});
    expect(fieldScripts(doc, "no such field")).toEqual({});
    expect(fieldSettings(doc, "price").format).toEqual({ kind: "number", decimals: 2, separators: "comma-dot", currency: "$", currencyFirst: true, negative: "minus" });
    expect(fieldSettings(doc, "long")).toEqual({
      format: { kind: "none" },
      validation: { kind: "range", min: 0, max: 100 },
      calculation: { kind: "formula", formula: "Price * Quantity" },
    });
    expect(fieldSettings(doc, "no such field").calculation).toEqual({ kind: "none" });
  });

  it("finds fields in a hierarchy, and a field from one of its widgets", () => {
    const b = builder(2);
    const order = b.d.addObject(b.dict({ T: b.S("order") }));
    // A field with two widgets on two pages: the scripts are the field's, not the widgets'.
    const total = b.d.addObject(b.dict({ FT: b.N("Tx"), T: b.S("total"), Parent: order, DA: b.S("/Helv 12 Tf 0 g"), AA: b.aa(NUMBER("$")) }));
    const first = b.widget(0, { Parent: total });
    const second = b.widget(1, { Parent: total });
    total.put("Kids", b.arr(first, second));
    // A name with a dot in one part.
    const dotted = b.widget(0, { FT: b.N("Tx"), T: b.S("net.price"), Parent: order, DA: b.S("/Helv 12 Tf 0 g"), AA: b.aa({ V: "AFRange_Validate(true, 1, false, 0);" }) });
    order.put("Kids", b.arr(total, dotted));
    b.fields.push(order);
    // Entries that are not JavaScript actions say nothing.
    const odd = b.field("odd");
    odd.put("AA", b.dict({ F: b.dict({ S: b.N("URI"), URI: b.S("http://example.com/") }), V: b.dict({ S: b.N("JavaScript") }), K: b.N("Nothing") }));
    // /AA is not inherited: a script on a group of fields is not its members'.
    order.put("AA", b.aa({ C: TOTAL }));
    const { doc } = b.finish();

    expect(fieldScripts(doc, "order.total").format).toBe(NUMBER("$").F);
    expect(fieldScripts(doc, second).format).toBe(NUMBER("$").F);
    expect(fieldScripts(doc, total).keystroke).toBe(NUMBER("$").K);
    expect(fieldScripts(doc, "order.net.price")).toEqual({ validate: "AFRange_Validate(true, 1, false, 0);" });
    expect(fieldScripts(doc, "order")).toEqual({});
    expect(fieldScripts(doc, "total")).toEqual({});
    expect(fieldScripts(doc, "odd")).toEqual({});

    // Shown formatted on both pages, from one value.
    fill(doc, "order.total", "-1234.5");
    expect(value(total)).toBe("-1234.5");
    expect(appearance(first).text).toBe("-$1,234.50");
    expect(appearance(second).text).toBe("-$1,234.50");
    expect(first.get("V").isNull()).toBe(true);
    expect(() => checkBeforeSet(doc, "order.net.price", "0")).toThrow(INVALID_VALUE + "The value must be 1 or more.");
    const again = reopen(save(doc));
    validatePdf(save(doc));
    const kids = again.getTrailer().get("Root", "AcroForm", "Fields").get(0).get("Kids").get(0);
    expect(value(kids)).toBe("-1234.5");
    expect(appearance(kids.get("Kids").get(1)).text).toBe("-$1,234.50");
  });

  it("makes more than one script of an action followed by another, so that it is not taken for Acrobat's own", () => {
    const b = builder();
    const f = b.field("chained", { C: TOTAL });
    f.get("AA", "C").put("Next", b.dict({ S: b.N("JavaScript"), JS: b.S("app.alert(1)") }));
    const g = b.field("then", { C: TOTAL });
    g.get("AA", "C").put("Next", b.dict({ S: b.N("URI"), URI: b.S("http://example.com/") }));
    const { doc } = b.finish();
    expect(fieldSettings(doc, "chained").calculation).toEqual({ kind: "custom", script: TOTAL + "\napp.alert(1)" });
    expect(fieldSettings(doc, "then").calculation.kind).toBe("custom");
  });

  it("writes scripts as Acrobat does and keeps the calculation order", () => {
    const b = builder();
    b.field("a");
    b.field("b");
    b.field("sum");
    const { doc, at } = b.finish();
    const form = doc.getTrailer().get("Root", "AcroForm");
    setFieldScripts(doc, "sum", {
      format: { kind: "number", decimals: 1, separators: "dot-comma", currency: " €", currencyFirst: false, negative: "red" },
      validation: { kind: "range", min: 0, max: null },
      calculation: { kind: "simple", op: "SUM", fields: ["a", "b"] },
    });
    expect(fieldScripts(doc, "sum")).toEqual({
      format: 'AFNumber_Format(1, 2, 1, 0, " \\u20ac", false);',
      keystroke: 'AFNumber_Keystroke(1, 2, 1, 0, " \\u20ac", false);',
      validate: "AFRange_Validate(true, 0, false, 0);",
      calculate: 'AFSimple_Calculate("SUM", new Array ("a", "b"));',
    });
    expect(at.sum.get("AA", "C", "S").asName()).toBe("JavaScript");
    expect(form.get("CO").length).toBe(1);
    expect(calculatedFields(doc)).toEqual([{ name: "sum", calculation: { kind: "simple", op: "SUM", fields: ["a", "b"] }, uses: ["a", "b"] }]);
    setFieldScripts(doc, at.sum, { calculation: { kind: "formula", formula: "a * b" } });
    expect(form.get("CO").length).toBe(1);
    expect(fill(doc, "a", "1,5")).toEqual(["sum"]);
    expect(fill(doc, "b", "-3")).toEqual(["sum"]);
    expect(value(at.sum)).toBe("-4.5");
    // (The euro sign is one byte in the font's encoding, which this test's reading of the stream does not decode.)
    expect(appearance(at.sum).text).toMatch(/^4,5 .$/);
    expect(appearance(at.sum).red).toBe(true);

    // A part that is not mentioned stays; a part set to none goes.
    setFieldScripts(doc, "sum", { format: { kind: "none" } });
    expect(Object.keys(fieldScripts(doc, "sum")).sort()).toEqual(["calculate", "validate"]);
    applyFormat(doc, "sum");
    expect(appearance(at.sum)).toEqual({ text: "-4.5", red: false });
    setFieldScripts(doc, "sum", { validation: { kind: "none" }, calculation: { kind: "none" } });
    expect(fieldScripts(doc, "sum")).toEqual({});
    expect(at.sum.get("AA").isNull()).toBe(true);
    expect(form.get("CO").isNull()).toBe(true);
    expect(() => setFieldScripts(doc, "gone", { format: { kind: "none" } })).toThrow("no longer exists");
    validatePdf(save(doc));
  });
});

describe("calculated fields", () => {
  it("works a chain three deep out in the document's order", () => {
    const { doc, at } = invoice();
    expect(fill(doc, "Price", "19.99")).toEqual(["Subtotal", "Tax", "Total"]);
    expect([value(at.Subtotal), value(at.Tax), value(at.Total)]).toEqual(["0", "0", "0"]);
    expect(fill(doc, "Quantity", "3")).toEqual(["Subtotal", "Total"]);
    expect(fill(doc, "TaxRate", "0.2")).toEqual(["Tax", "Total"]);
    expect([value(at.Subtotal), value(at.Tax), value(at.Total)]).toEqual(["59.97", "11.994", "71.964"]);
    expect(appearance(at.Subtotal).text).toBe("$59.97");
    expect(appearance(at.Tax).text).toBe("$11.99");
    expect(appearance(at.Total).text).toBe("$71.96");
    expect(appearance(at.TaxRate).text).toBe("20.0%");
    expect(appearance(at.Price).text).toBe("$19.99");
    expect(appearance(at.Quantity).text).toBe("3");
    // Nothing moves when nothing changed.
    expect(afterChange(doc, [])).toEqual({ recalculated: [] });
    // A change that leaves a result as it was does not count it.
    expect(fill(doc, "TaxRate", "0.20")).toEqual([]);
    expect(fill(doc, "Quantity", "")).toEqual(["Subtotal", "Tax", "Total"]);
    expect([value(at.Subtotal), value(at.Tax), value(at.Total)]).toEqual(["0", "0", "0"]);
    expect(cycles(calculatedFields(doc))).toEqual([]);
    validatePdf(save(doc));
  });

  it("runs the order as it stands, as Acrobat does, even when it is the wrong way round", () => {
    const { doc, at } = invoice(["Total", "Tax", "Subtotal"]);
    fill(doc, "Price", "10");
    fill(doc, "TaxRate", "0.5");
    // One pass from first to last: Total is worked out before the Subtotal it reads has moved.
    expect(fill(doc, "Quantity", "2")).toEqual(["Subtotal"]);
    expect([value(at.Subtotal), value(at.Tax), value(at.Total)]).toEqual(["20", "0", "0"]);
    expect(afterChange(doc, [])).toEqual({ recalculated: ["Total", "Tax"] });
    expect([value(at.Subtotal), value(at.Tax), value(at.Total)]).toEqual(["20", "10", "20"]);
    expect(afterChange(doc, [])).toEqual({ recalculated: ["Total"] });
    expect([value(at.Subtotal), value(at.Tax), value(at.Total)]).toEqual(["20", "10", "30"]);
    expect(afterChange(doc, [])).toEqual({ recalculated: [] });
    expect(calculatedFields(doc).map((f) => f.name)).toEqual(["Total", "Tax", "Subtotal"]);
  });

  it("leaves out a calculated field that the order does not list", () => {
    const b = builder();
    b.field("a", {}, { value: "2" });
    b.field("listed", { C: 'AFSimple_Calculate("PRD", new Array ("a", "a"));' });
    b.field("unlisted", { C: 'AFSimple_Calculate("PRD", new Array ("a", "a"));' }, { calculated: false, value: "old" });
    const { doc, at } = b.finish();
    expect(afterChange(doc, ["a"])).toEqual({ recalculated: ["listed"] });
    expect(value(at.listed)).toBe("4");
    expect(value(at.unlisted)).toBe("old");
  });

  it("takes a group's name for all its fields in a simple calculation, and passes over names that are no field", () => {
    const b = builder();
    const items = b.d.addObject(b.dict({ T: b.S("items") }));
    const kids = ["a", "b", "c"].map((name, i) => b.widget(0, { FT: b.N("Tx"), T: b.S(name), Parent: items, DA: b.S("/Helv 12 Tf 0 g"), V: b.S(String(i + 2)) }));
    items.put("Kids", b.arr(...kids));
    b.fields.push(items);
    b.field("sum", { C: 'AFSimple_Calculate("SUM", new Array ("items"));' });
    b.field("product", { C: 'AFSimple_Calculate("PRD", new Array ("items", "gone"));' });
    b.field("average", { C: 'AFSimple_Calculate("AVG", new Array ("items.a", "items.c", "gone"));' });
    b.field("formula", { C: "/** BVCALC items\\.a + gone EVCALC **/\nevent.value=" + get("items.a") + "+" + get("gone") });
    const { doc, at } = b.finish();
    expect(afterChange(doc, [])).toEqual({ recalculated: ["sum", "product", "average", "formula"] });
    expect([value(at.sum), value(at.product), value(at.average), value(at.formula)]).toEqual(["9", "24", "3", "2"]);
  });

  it("reports fields that go round in a circle", () => {
    const b = builder();
    b.field("a", { C: "/** BVCALC b + 1 EVCALC **/\nevent.value=" + get("b") + "+1" });
    b.field("b", { C: 'AFSimple_Calculate("SUM", new Array ("a"));' });
    const { doc, at } = b.finish();
    expect(cycles(calculatedFields(doc))).toEqual([["a", "b"]]);
    // Each change moves them on a step, as in Acrobat; it does not loop.
    expect(afterChange(doc, [])).toEqual({ recalculated: ["a", "b"] });
    expect([value(at.a), value(at.b)]).toEqual(["1", "1"]);
    afterChange(doc, []);
    expect([value(at.a), value(at.b)]).toEqual(["2", "2"]);
  });

  it("keeps a custom script byte for byte and never runs it", () => {
    const b = builder();
    b.field("Price", {}, { value: "21" });
    b.field("double", { C: CUSTOM, F: "event.value = 'formatted by a script';", V: "event.rc = false;" }, { stream: true, value: "as it was" });
    b.field("inline", { C: CUSTOM }, { value: "untouched" });
    const { doc, at } = b.finish();
    const bytesOf = (field: Obj, key: string) => field.get("AA", key, "JS").readRawStream().asUint8Array().slice();
    const before = bytesOf(at.double, "C");
    // Drawn as a viewer that runs no scripts draws it: the value as it is.
    const page = doc.loadPage(0);
    const widget = page.getWidgets().find((w) => w.getName() === "double")!;
    widget.setTextValue("as it was");
    widget.update();
    expect(appearance(at.double).text).toBe("as it was");

    expect(fieldSettings(doc, "double")).toEqual({
      format: { kind: "custom", script: "event.value = 'formatted by a script';" },
      validation: { kind: "custom", script: "event.rc = false;" },
      calculation: { kind: "custom", script: CUSTOM },
    });
    expect(calculatedFields(doc).map((f) => [f.name, f.calculation.kind, f.uses])).toEqual([["double", "custom", []], ["inline", "custom", []]]);
    expect(fill(doc, "Price", "50")).toEqual([]);
    formatAll(doc);
    applyFormat(doc, "double");
    // A custom validation rejects nothing here, and a custom format formats nothing.
    expect(() => checkBeforeSet(doc, "double", "anything")).not.toThrow();
    expect(value(at.double)).toBe("as it was");
    expect(value(at.inline)).toBe("untouched");
    expect(appearance(at.double).text).toBe("as it was");

    // Written back as read, the scripts are not touched: the same stream objects.
    const number = at.double.get("AA", "C", "JS").asIndirect();
    setFieldScripts(doc, "double", fieldSettings(doc, "double"));
    expect(at.double.get("AA", "C", "JS").asIndirect()).toBe(number);
    expect(at.double.get("AA", "C", "JS").isStream()).toBe(true);
    expect(bytesOf(at.double, "C")).toEqual(before);
    expect(new TextDecoder().decode(before)).toBe(CUSTOM);

    const bytes = save(doc);
    validatePdf(bytes);
    const again = reopen(bytes);
    const fields = fieldsOf(again);
    expect(fields.double.get("AA", "C", "JS").readStream().asUint8Array().slice()).toEqual(before);
    expect(fields.inline.get("AA", "C", "JS").asString()).toBe(CUSTOM);
    expect(fieldScripts(again, "double")).toEqual({ calculate: CUSTOM, format: "event.value = 'formatted by a script';", validate: "event.rc = false;" });
    expect(value(fields.double)).toBe("as it was");
  });

  it("works 2,000 calculated fields out quickly enough", () => {
    const b = builder(20);
    b.field("a", {}, { value: "1" });
    b.field("b", {}, { value: "2" });
    const names: string[] = [];
    for (let i = 0; i < 2000; i++) {
      const name = "f" + i;
      // Half formulas, half simple sums that build on the field before.
      const script = i % 2 === 0
        ? "/** BVCALC a * " + (i + 1) + " + b EVCALC **/\nevent.value=" + get("a") + "*" + (i + 1) + "+" + get("b")
        : 'AFSimple_Calculate("SUM", new Array ("a", "f' + (i - 1) + '"));';
      b.field(name, { ...NUMBER("$"), C: script }, { page: i % 20 });
      names.push(name);
    }
    const { doc, at } = b.finish();
    let start = performance.now();
    const first = afterChange(doc, ["a"]);
    const all = performance.now() - start;
    expect(first.recalculated).toEqual(names);
    expect(value(at.f0)).toBe("3");
    expect(value(at.f1999)).toBe("2002");
    expect(appearance(at.f1999).text).toBe("$2,002.00");

    start = performance.now();
    expect(afterChange(doc, ["a"]).recalculated).toEqual([]);
    const none = performance.now() - start;

    at.a.put("V", doc.newString("2"));
    start = performance.now();
    expect(afterChange(doc, ["a"]).recalculated).toHaveLength(2000);
    const again = performance.now() - start;
    expect(value(at.f1999)).toBe("4002");

    start = performance.now();
    formatAll(doc);
    const formatting = performance.now() - start;
    console.info(
      "afterChange with 2,000 calculated fields on 20 pages: " + all.toFixed(0) + " ms when every one changes (first time), " +
        again.toFixed(0) + " ms when every one changes again, " + none.toFixed(0) + " ms when none does; formatAll " + formatting.toFixed(0) + " ms",
    );
    expect(all).toBeLessThan(5000);
    expect(again).toBeLessThan(5000);
    expect(none).toBeLessThan(2000);
    expect(formatting).toBeLessThan(5000);
    validatePdf(save(doc));
  }, 120000);
});

describe("what a field shows", () => {
  it("shows the formatted text while the value stays as typed, through saving and opening again", () => {
    const { doc, at } = invoice();
    fill(doc, "Price", "1234.5");
    fill(doc, "Quantity", "2");
    fill(doc, "TaxRate", "0.075");
    expect(value(at.Price)).toBe("1234.5");
    expect(appearance(at.Price)).toEqual({ text: "$1,234.50", red: false });
    expect(value(at.Total)).toBe("2654.175");
    expect(appearance(at.Total)).toEqual({ text: "$2,654.18", red: false });
    expect(appearance(at.TaxRate).text).toBe("7.5%");

    // Updating every widget again, as every later edit does, draws nothing anew.
    expect(updateAll(doc)).toBe(0);
    expect(appearance(at.Price).text).toBe("$1,234.50");
    // Nor does drawing the page.
    expect(matchesGolden("formrun-invoice", render(doc))).toBe(true);
    expect(appearance(at.Price).text).toBe("$1,234.50");

    for (const options of ["", "garbage=3,compress", "appearance=yes"]) {
      const bytes = save(doc, options);
      validatePdf(bytes);
      const again = reopen(bytes);
      // What a reader of the page sees, read off the page as it is drawn, fields and all.
      const seen = pageText(again);
      expect(seen, options).toContain("$1,234.50");
      expect(seen, options).toContain("$2,654.18");
      expect(seen, options).toContain("7.5%");
      expect(seen, options).not.toContain("1234.5");
      expect(seen, options).not.toContain("0.075");
      const fields = fieldsOf(again);
      expect(value(fields.Price), options).toBe("1234.5");
      expect(value(fields.TaxRate), options).toBe("0.075");
      expect(value(fields.Total), options).toBe("2654.175");
      expect(appearance(fields.Price), options).toEqual({ text: "$1,234.50", red: false });
      expect(appearance(fields.Total), options).toEqual({ text: "$2,654.18", red: false });
      // The reopened file is the same picture, and updating its widgets leaves it.
      expect(matchesGolden("formrun-invoice", render(again)), options).toBe(true);
      expect(updateAll(again), options).toBe(0);
      expect(appearance(fields.Price).text, options).toBe("$1,234.50");
      expect(fieldSettings(again, "Total").calculation, options).toEqual({ kind: "simple", op: "SUM", fields: ["Subtotal", "Tax"] });
    }
    // The document saved from is itself still right.
    expect(value(at.Price)).toBe("1234.5");
    expect(appearance(at.Price).text).toBe("$1,234.50");
  });

  it("draws the next change correctly, in the same document and after opening it again", () => {
    const { doc, at } = invoice();
    fill(doc, "Price", "5");
    expect(appearance(at.Price).text).toBe("$5.00");
    fill(doc, "Price", "6.125");
    expect(value(at.Price)).toBe("6.125");
    expect(appearance(at.Price).text).toBe("$6.13");
    // Set without formatting, MuPDF draws the value as it is: the formatted text is not stuck.
    const page = doc.loadPage(0);
    const widget = page.getWidgets().find((w) => w.getName() === "Price")!;
    widget.setTextValue("7");
    widget.update();
    expect(appearance(at.Price).text).toBe("7");
    applyFormat(doc, "Price");
    expect(appearance(at.Price).text).toBe("$7.00");
    expect(value(at.Price)).toBe("7");
    expect(widget.getValue()).toBe("7");

    const again = reopen(save(doc));
    const fields = fieldsOf(again);
    expect(appearance(fields.Price).text).toBe("$7.00");
    expect(fill(again, "Price", "8")).toEqual([]);
    expect(value(fields.Price)).toBe("8");
    expect(appearance(fields.Price).text).toBe("$8.00");
    expect(fill(again, "Quantity", "4")).toEqual(["Subtotal", "Total"]);
    expect(appearance(fields.Subtotal).text).toBe("$32.00");
    expect(appearance(fields.Price).text).toBe("$8.00");
    // Emptied, it shows nothing.
    fill(again, "Price", "");
    expect(value(fields.Price)).toBe("");
    expect(appearance(fields.Price).text).toBe("");
    expect(appearance(fields.Subtotal).text).toBe("$0.00");
    const bytes = save(again);
    validatePdf(bytes);
    expect(appearance(fieldsOf(reopen(bytes)).Subtotal).text).toBe("$0.00");

    // Saved as an addition to the file it was opened from, the same holds.
    fill(again, "Price", "-9.5");
    fill(again, "Quantity", "2");
    const added = save(again, "incremental");
    validatePdf(added);
    const third = fieldsOf(reopen(added));
    expect([value(third.Price), appearance(third.Price).text]).toEqual(["-9.5", "-$9.50"]);
    expect([value(third.Subtotal), appearance(third.Subtotal).text]).toEqual(["-19", "-$19.00"]);
  });

  it("shows negative numbers in red where the format says so, and only those", () => {
    const b = builder();
    b.field("balance", NUMBER("$", 3), { align: 2 });
    b.field("plain", NUMBER("$", 1));
    // The colour comes from the form's default when the field has none of its own.
    const inherit = b.field("inherit", NUMBER("", 1));
    inherit.delete("DA");
    const { doc, at } = b.finish();
    fill(doc, "balance", "-1234.5");
    fill(doc, "plain", "-2");
    fill(doc, "inherit", "-3");
    expect(value(at.balance)).toBe("-1234.5");
    expect(appearance(at.balance)).toEqual({ text: "($1,234.50)", red: true });
    expect(appearance(at.plain)).toEqual({ text: "$2.00", red: true });
    expect(appearance(at.inherit)).toEqual({ text: "3.00", red: true });
    // The field's own colour is as it was.
    expect(at.balance.get("DA").asString()).toBe("/Helv 12 Tf 0 g");
    expect(at.inherit.get("DA").isNull()).toBe(true);
    expect(updateAll(doc)).toBe(0);

    const drawn = render(doc);
    expect(drawn.red).toBeGreaterThan(50);
    expect(matchesGolden("formrun-negative-red", drawn)).toBe(true);
    const bytes = save(doc);
    validatePdf(bytes);
    const again = reopen(bytes);
    const fields = fieldsOf(again);
    expect(value(fields.balance)).toBe("-1234.5");
    expect(appearance(fields.balance)).toEqual({ text: "($1,234.50)", red: true });
    expect(matchesGolden("formrun-negative-red", render(again))).toBe(true);

    // Positive again: black again.
    fill(again, "balance", "1234.5");
    fill(again, "plain", "2");
    fill(again, "inherit", "0");
    expect(appearance(fields.balance)).toEqual({ text: "$1,234.50", red: false });
    expect(appearance(fields.plain)).toEqual({ text: "$2.00", red: false });
    expect(render(again).red).toBe(0);
  });

  it("formats every field at once after values were put in from outside", () => {
    const b = builder();
    b.field("when", { F: 'AFDate_FormatEx("d mmm yyyy");', K: 'AFDate_KeystrokeEx("d mmm yyyy");' });
    b.field("time", { F: "AFTime_Format(1);", K: "AFTime_Keystroke(1);" });
    b.field("phone", { F: "AFSpecial_Format(2);", K: "AFSpecial_Keystroke(2);" });
    b.field("share", { F: "AFPercent_Format(0, 0);", K: "AFPercent_Keystroke(0, 0);" });
    b.field("note");
    b.field("odd", NUMBER("$"));
    const { doc, at } = b.finish();
    // As an import does: straight into the dictionaries.
    const typed = { when: "2026-12-23", time: "14:30", phone: "5551234567", share: "0.07", note: "as typed", odd: "not a number" };
    for (const [name, text] of Object.entries(typed)) at[name].put("V", doc.newString(text));
    formatAll(doc);
    expect(appearance(at.when).text).toBe("23 Dec 2026");
    expect(appearance(at.time).text).toBe("2:30 pm");
    expect(appearance(at.phone).text).toBe("(555) 123-4567");
    expect(appearance(at.share).text).toBe("7%");
    // A number field shows nothing for what is not a number, as Acrobat does; the value is kept.
    expect(appearance(at.odd).text).toBe("");
    for (const [name, text] of Object.entries(typed)) expect(value(at[name]), name).toBe(text);
    const bytes = save(doc);
    validatePdf(bytes);
    const fields = fieldsOf(reopen(bytes));
    expect(appearance(fields.when).text).toBe("23 Dec 2026");
    expect(value(fields.when)).toBe("2026-12-23");
    expect(value(fields.odd)).toBe("not a number");
  });

  it("goes back with undo when the document keeps a journal", () => {
    const { doc, at } = invoice();
    doc.enableJournal();
    const step = (name: string, text: string) => {
      doc.beginOperation("Fill in field");
      fill(doc, name, text);
      doc.endOperation();
    };
    step("Price", "10");
    step("Quantity", "2");
    expect([value(at.Subtotal), appearance(at.Subtotal).text, appearance(at.Price).text]).toEqual(["20", "$20.00", "$10.00"]);
    step("Quantity", "5");
    expect([value(at.Subtotal), appearance(at.Subtotal).text]).toEqual(["50", "$50.00"]);
    doc.undo();
    expect([value(at.Quantity), value(at.Subtotal), appearance(at.Subtotal).text, appearance(at.Price).text]).toEqual(["2", "20", "$20.00", "$10.00"]);
    expect(updateAllInOperation(doc)).toBe(0);
    expect(appearance(at.Subtotal).text).toBe("$20.00");
    doc.redo();
    expect([value(at.Subtotal), appearance(at.Subtotal).text]).toEqual(["50", "$50.00"]);
  });
});

function updateAllInOperation(doc: Doc): number {
  doc.beginOperation("Update");
  const redrawn = updateAll(doc);
  doc.endOperation();
  return redrawn;
}

describe("checking before a value is set", () => {
  it("rejects with INVALID_VALUE and words for the user", () => {
    const b = builder();
    b.field("Quantity", { V: "AFRange_Validate(true, 0, true, 100);" }, { value: "7" });
    b.field("Price", NUMBER("$"));
    b.field("when", { F: 'AFDate_FormatEx("yyyy-mm-dd");', K: 'AFDate_KeystrokeEx("yyyy-mm-dd");' });
    b.field("zip", { F: "AFSpecial_Format(0);", K: "AFSpecial_Keystroke(0);" });
    b.field("free");
    const { doc, at } = b.finish();
    expect(INVALID_VALUE).toBe("INVALID_VALUE:");
    expect(() => checkBeforeSet(doc, "Quantity", "101")).toThrow(new Error("INVALID_VALUE:The value must be between 0 and 100."));
    expect(() => checkBeforeSet(doc, "Quantity", "-1")).toThrow(INVALID_VALUE + "The value must be between 0 and 100.");
    expect(() => checkBeforeSet(doc, "Quantity", "many")).toThrow(INVALID_VALUE + "The value must be a number.");
    expect(() => checkBeforeSet(doc, "Price", "ten")).toThrow(INVALID_VALUE + "This field takes a number, typed like 1234.56.");
    expect(() => checkBeforeSet(doc, "when", "31 February 2026")).toThrow(INVALID_VALUE + "This is not a date the field can read; type it like 2026-12-23.");
    expect(() => checkBeforeSet(doc, "zip", "1234")).toThrow(INVALID_VALUE + "A ZIP code has 5 digits, like 12345.");
    for (const [name, text] of [["Quantity", "100"], ["Quantity", "0"], ["Quantity", ""], ["Price", "10"], ["when", "23 Dec 2026"], ["zip", "02134"], ["free", "anything at all"], ["no such field", "x"]]) {
      expect(() => checkBeforeSet(doc, name, text), name + " " + text).not.toThrow();
    }
    // A rejected value changes nothing: the engine's own step never happens.
    expect(() => fill(doc, "Quantity", "101")).toThrow(INVALID_VALUE);
    expect(value(at.Quantity)).toBe("7");
    fill(doc, "when", "23 Dec 2026");
    expect(value(at.when)).toBe("23 Dec 2026");
    expect(appearance(at.when).text).toBe("2026-12-23");
  });
});
