import { afterEach, describe, expect, it } from "vitest";
import {
  addFields,
  allFields,
  calculationOrder,
  deleteFields,
  duplicateField,
  formFields,
  redrawFields,
  setCalculationOrder,
  setTabOrder,
  tabOrder,
  updateField,
  useMupdf,
  useScripts,
  type ScriptHooks,
} from "../src/engine/form-edit";
import type { FieldProps, FormField, NewField } from "../src/engine/form-types";
import type { Rect } from "../src/engine/types";
import { fixture, matchesGolden, mupdf, validatePdf } from "./helpers";

useMupdf(mupdf);

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = ReturnType<Doc["newNull"]>;
type Widget = InstanceType<typeof mupdf.PDFWidget>;

const LETTER: Rect = [0, 0, 612, 792];

function blank(pages = 1, box: Rect = LETTER, rotate: 0 | 90 | 180 | 270 = 0): Doc {
  const doc = new mupdf.PDFDocument();
  for (let i = 0; i < pages; i++) doc.insertPage(-1, doc.addPage(box, rotate, {}, ""));
  return doc;
}

const open = (bytes: Uint8Array) => mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;
const formPdf = () => open(fixture("form.pdf"));

/** Save, check the file, and open it again. */
function saved(doc: Doc): Doc {
  const bytes = doc.saveToBuffer("").asUint8Array().slice();
  validatePdf(bytes);
  return open(bytes.slice());
}

const items = (o: Obj): Obj[] => (o.isArray() ? Array.from({ length: o.length }, (_, i) => o.get(i)) : []);
const keysOf = (o: Obj) => {
  const found: string[] = [];
  if (o.isDictionary()) o.forEach((_, k) => found.push(String(k)));
  return found;
};
const acro = (doc: Doc) => doc.getTrailer().get("Root", "AcroForm");
const object = (doc: Doc, id: number) => doc.newIndirect(id);

type Picture = { width: number; height: number; pixels: ArrayBuffer };

/** A page's picture, as matchesGolden takes it. */
function render(doc: Doc, index: number, scale = 1): Picture {
  const page = doc.loadPage(index);
  const pixmap = page.toPixmap([scale, 0, 0, scale, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true);
  const [width, height, stride, n] = [pixmap.getWidth(), pixmap.getHeight(), pixmap.getStride(), pixmap.getNumberOfComponents()];
  const from = pixmap.getPixels();
  const rgba = new Uint8Array(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) for (let c = 0; c < 3; c++) rgba[(y * width + x) * 4 + c] = from[y * stride + x * n + c];
  pixmap.destroy();
  page.destroy();
  return { width, height, pixels: rgba.buffer };
}

/** Calls back for each pixel of an area given in page space. */
function eachPixel(picture: Picture, area: Rect, scale: number, see: (at: number) => void): void {
  for (let y = Math.max(0, Math.floor(area[1] * scale)); y < Math.min(picture.height, Math.ceil(area[3] * scale)); y++) {
    for (let x = Math.max(0, Math.floor(area[0] * scale)); x < Math.min(picture.width, Math.ceil(area[2] * scale)); x++) see((y * picture.width + x) * 4);
  }
}

/** How many pixels of an area of a picture are not white. */
function ink(picture: Picture, area: Rect, scale = 1): number {
  const data = new Uint8Array(picture.pixels);
  let count = 0;
  eachPixel(picture, area, scale, (at) => {
    if (data[at] < 200 || data[at + 1] < 200 || data[at + 2] < 200) count++;
  });
  return count;
}

/** The colours of an area of a picture, pixel by pixel. */
function crop(picture: Picture, area: Rect, scale: number): number[] {
  const data = new Uint8Array(picture.pixels);
  const out: number[] = [];
  eachPixel(picture, area, scale, (at) => out.push(data[at], data[at + 1], data[at + 2]));
  return out;
}

/** How many pixels of an area differ between two pictures. */
function changed(a: Picture, b: Picture, area: Rect, scale = 1): number {
  const [p, q] = [crop(a, area, scale), crop(b, area, scale)];
  expect(p.length).toBe(q.length);
  let count = 0;
  for (let i = 0; i < p.length; i += 3) if (Math.abs(p[i] - q[i]) + Math.abs(p[i + 1] - q[i + 1]) + Math.abs(p[i + 2] - q[i + 2]) > 60) count++;
  return count;
}

/** MuPDF's own view of a page's widgets: what the engine's getFields and annotId go by. */
function live<T>(doc: Doc, index: number, run: (widgets: Widget[]) => T): T {
  const page = doc.loadPage(index);
  const widgets = page.getWidgets();
  try {
    return run(widgets);
  } finally {
    for (const w of widgets) w.destroy();
    page.destroy();
  }
}

/** Fill in through MuPDF's own widget API, as the engine does, and have every widget drawn again. */
function fill(doc: Doc, index: number, id: number, how: (widget: Widget) => void): void {
  live(doc, index, (widgets) => {
    const widget = widgets.find((w) => w.getObject().asIndirect() === id);
    if (!widget) throw new Error("no widget " + id);
    how(widget);
    for (const w of widgets) w.update();
  });
}

const isWidget = (o: Obj) => o.get("Subtype").isName() && o.get("Subtype").asName() === "Widget";

/**
 * Every rule of the field tree, read from the raw objects: each kid's /Parent
 * is the node that lists it, no node is listed twice, no group or field is
 * empty, a node's kids are all fields or all its widgets, every widget is in
 * exactly one page's /Annots (once) and every widget on a page is in the
 * tree, every widget has an appearance, a button's state is one it has an
 * appearance for, a radio group's value is Off or a state of one of its
 * buttons, and /CO lists only fields of the tree.
 */
function checkTree(doc: Doc): void {
  const form = acro(doc);
  const onPages = new Map<number, number>();
  for (let i = 0; i < doc.countPages(); i++) {
    for (const annot of items(doc.findPage(i).get("Annots"))) {
      if (!isWidget(annot)) continue;
      expect(annot.isIndirect()).toBe(true);
      expect(onPages.has(annot.asIndirect()), "widget " + annot.asIndirect() + " is listed twice").toBe(false);
      onPages.set(annot.asIndirect(), i);
    }
  }
  if (form.isNull()) {
    expect(onPages.size).toBe(0);
    return;
  }
  const seen = new Set<number>();
  const fields = new Set<number>();
  const inTree = new Set<number>();
  const walk = (node: Obj, parent: Obj | null) => {
    expect(node.isIndirect() && node.isDictionary()).toBe(true);
    expect(seen.has(node.asIndirect()), "node " + node.asIndirect() + " is listed twice").toBe(false);
    seen.add(node.asIndirect());
    if (parent) expect(node.get("Parent").asIndirect()).toBe(parent.asIndirect());
    else expect(node.get("Parent").isNull()).toBe(true);
    const kids = node.get("Kids");
    if (node.get("T").isNull()) {
      // A widget of its parent field.
      expect(isWidget(node) && parent !== null && kids.isNull()).toBe(true);
    } else if (kids.isArray()) {
      expect(isWidget(node)).toBe(false);
      expect(kids.length, "empty node " + node.get("T").asString()).toBeGreaterThan(0);
      const named = items(kids).filter((k) => !k.get("T").isNull()).length;
      expect(named === 0 || named === kids.length).toBe(true);
      if (named === 0) {
        expect(node.getInheritable("FT").isName()).toBe(true);
        fields.add(node.asIndirect());
      }
      for (const kid of items(kids)) walk(kid, node);
    } else {
      expect(isWidget(node)).toBe(true);
      expect(node.getInheritable("FT").isName()).toBe(true);
      fields.add(node.asIndirect());
    }
    if (isWidget(node)) {
      inTree.add(node.asIndirect());
      const normal = node.get("AP", "N");
      expect(normal.isDictionary(), "widget " + node.asIndirect() + " has no appearance").toBe(true);
      if (!normal.isStream()) {
        const state = node.get("AS");
        expect(state.isName() && keysOf(normal).includes(state.asName())).toBe(true);
        expect(keysOf(normal)).toContain("Off");
      }
    }
  };
  for (const node of items(form.get("Fields"))) walk(node, null);
  expect([...inTree].sort()).toEqual([...onPages.keys()].sort());
  for (const entry of items(form.get("CO"))) expect(fields.has(entry.asIndirect())).toBe(true);
  for (const number of fields) {
    const field = object(doc, number);
    const flags = field.getInheritable("Ff");
    if (field.getInheritable("FT").asName() !== "Btn" || !flags.isNumber() || !(flags.asNumber() & (1 << 15))) continue;
    const states = items(field.get("Kids")).flatMap((k) => keysOf(k.get("AP", "N")));
    expect(["Off", ...states]).toContain(field.get("V").asName());
  }
}

const names = (doc: Doc, page = 0) => formFields(doc, page).map((f) => f.name);
const byName = (doc: Doc, name: string, page = 0): FormField => {
  const found = formFields(doc, page).find((f) => f.name === name);
  if (!found) throw new Error("no field " + name);
  return found;
};
const stream = (doc: Doc, id: number) => object(doc, id).get("AP", "N").readStream().asString();

afterEach(() => useScripts(null));

/** One of each type, in a few styles. */
const SHOWCASE: NewField[] = [
  {
    type: "text",
    bounds: [40, 40, 280, 64],
    props: {
      name: "person.name", tooltip: "Your full name", required: true, borderColor: [0, 0, 0.6], borderWidth: 1, fillColor: [0.95, 0.95, 1],
      textFont: "serif", textSize: 14, textColor: [0.5, 0, 0], align: "center", defaultValue: "Ada Lovelace", maxLength: 40,
    },
  },
  {
    type: "text",
    bounds: [300, 40, 560, 64],
    props: { name: "code", comb: true, maxLength: 8, textFont: "mono", textSize: 12, borderStyle: "dashed", borderWidth: 2, borderColor: [0, 0.4, 0], defaultValue: "AB12", scroll: false },
  },
  {
    type: "text",
    bounds: [40, 80, 280, 150],
    props: { name: "notes", multiline: true, textSize: 10, borderStyle: "inset", borderWidth: 2, fillColor: [1, 1, 0.9], defaultValue: "Several lines of text that wrap within the field's box.", align: "left" },
  },
  { type: "text", bounds: [300, 80, 560, 104], props: { name: "secret", password: true, borderStyle: "underline", borderWidth: 2, defaultValue: "hunter2", align: "right", readOnly: true } },
  { type: "text", bounds: [300, 114, 330, 150], props: { name: "turned", rotation: 90, textSize: 9, defaultValue: "up", fillColor: [0.9, 1, 0.9] } },
  { type: "checkbox", bounds: [40, 170, 60, 190], props: { name: "agree", checkedByDefault: true, exportValue: "Agreed", borderColor: [0, 0, 0], fillColor: [1, 1, 1] } },
  { type: "checkbox", bounds: [70, 170, 90, 190], props: { name: "cross", checkStyle: "cross", checkedByDefault: true, textColor: [0.8, 0, 0], borderStyle: "beveled", borderWidth: 2, fillColor: [0.8, 0.8, 0.8] } },
  { type: "checkbox", bounds: [100, 170, 120, 190], props: { name: "star", checkStyle: "star", checkedByDefault: true, borderColor: null, fillColor: [1, 0.9, 0.6] } },
  { type: "checkbox", bounds: [130, 170, 150, 190], props: { name: "diamond", checkStyle: "diamond", checkedByDefault: true, borderStyle: "dashed" } },
  { type: "checkbox", bounds: [160, 170, 180, 190], props: { name: "square", checkStyle: "square", checkedByDefault: true, textSize: 8 } },
  { type: "checkbox", bounds: [190, 170, 210, 190], props: { name: "empty" } },
  { type: "radio", bounds: [300, 170, 320, 190], props: { name: "size", exportValue: "S", tooltip: "Pick a size", fillColor: [1, 1, 1] } },
  { type: "radio", bounds: [330, 170, 350, 190], props: { name: "size", exportValue: "M", checkedByDefault: true, fillColor: [1, 1, 1] } },
  { type: "radio", bounds: [360, 170, 380, 190], props: { name: "size", exportValue: "L", checkStyle: "check", borderWidth: 2 } },
  {
    type: "combo",
    bounds: [40, 210, 280, 232],
    props: {
      name: "colour", options: [{ label: "Red", value: "r" }, { label: "Green", value: "g" }, { label: "Blue", value: "Blue" }],
      defaultValue: "g", editable: true, fillColor: [0.9, 0.95, 1], textSize: 11,
    },
  },
  {
    type: "list",
    bounds: [300, 210, 560, 270],
    props: { name: "fruit", options: [{ label: "Pear", value: "Pear" }, { label: "Apple", value: "a" }, { label: "Fig", value: "Fig" }], sort: true, multiSelect: true, defaultValue: "a", textFont: "serif", borderWidth: 1 },
  },
  { type: "button", bounds: [40, 250, 160, 276], props: { name: "send", caption: "Reset form", action: { kind: "reset" } } },
  {
    type: "button",
    bounds: [170, 250, 280, 276],
    props: { name: "visit", caption: "Website", action: { kind: "uri", uri: "https://example.com/a b" }, borderStyle: "solid", fillColor: [0.2, 0.3, 0.7], textColor: [1, 1, 1], textFont: "serif", textSize: 13 },
  },
  { type: "signature", bounds: [40, 290, 280, 340], props: { name: "sign.here", borderStyle: "dashed", fillColor: [0.97, 0.97, 0.97], tooltip: "Sign here" } },
];

/** Checks that every setting asked for reads back, for the field at each place. */
function expectProps(fields: FormField[], wanted: NewField[]): void {
  expect(fields.length).toBe(wanted.length);
  wanted.forEach((item, i) => {
    const got = fields.find((f) => f.bounds.every((v, k) => Math.abs(v - item.bounds[k]) < 0.01));
    expect(got, "a field at " + item.bounds.join(" ")).toBeDefined();
    expect(got!.type).toBe(item.type);
    for (const [key, value] of Object.entries(item.props ?? {})) {
      const read = (got as unknown as Record<string, unknown>)[key];
      if (key === "options" && item.props!.sort) {
        expect(read).toEqual([...item.props!.options!].sort((a, b) => a.label.localeCompare(b.label)));
      } else if (key === "action" && (value as { kind: string }).kind === "uri") {
        expect(read).toEqual({ kind: "uri", uri: "https://example.com/a%20b" });
      } else expect(read, item.type + " " + i + " " + key).toEqual(value);
    }
  });
}

describe("adding fields", () => {
  it("adds every type, reads everything back, draws it, and survives filling in and saving", () => {
    const doc = blank(2);
    const ids = addFields(doc, 0, SHOWCASE);
    expect(ids.length).toBe(SHOWCASE.length);
    expect(new Set(ids).size).toBe(ids.length);
    checkTree(doc);

    // The ids are what the engine's annotId gives: the widgets' object numbers, in the page's order.
    expect(live(doc, 0, (widgets) => widgets.map((w) => w.getObject().asIndirect()))).toEqual(ids);
    expect(live(doc, 0, (widgets) => widgets.map((w) => w.getFieldType()))).toEqual([
      "text", "text", "text", "text", "text", "checkbox", "checkbox", "checkbox", "checkbox", "checkbox", "checkbox",
      "radiobutton", "radiobutton", "radiobutton", "combobox", "listbox", "button", "button", "signature",
    ]);

    const fields = formFields(doc, 0);
    expect(fields.map((f) => f.id)).toEqual(ids);
    expect(fields.map((f) => f.tabIndex)).toEqual(ids.map((_, i) => i));
    expectProps(fields, SHOWCASE);
    // What was not asked for takes the usual values.
    expect(fields[0]).toMatchObject({
      visibility: "visible", rotation: 0, readOnly: false, borderStyle: "solid", multiline: false, password: false, comb: false, scroll: true,
      value: "Ada Lovelace", format: { kind: "none" }, validation: { kind: "none" }, calculation: { kind: "none" },
    });
    expect(fields[5]).toMatchObject({ value: "Agreed", on: true, checkStyle: "check", textSize: 0 });
    expect(fields[10]).toMatchObject({ value: "Off", on: false, exportValue: "Yes", checkedByDefault: false });
    expect(fields.slice(11, 14).map((f) => [f.value, f.on, f.exportValue, f.checkStyle, f.tooltip])).toEqual([
      ["M", false, "S", "circle", "Pick a size"],
      ["M", true, "M", "circle", "Pick a size"],
      ["M", false, "L", "check", "Pick a size"],
    ]);
    expect(fields[14]).toMatchObject({ value: "g", editable: true, sort: false });
    expect(fields[15]).toMatchObject({ value: "a", multiSelect: true });
    expect(fields[16]).toMatchObject({ borderStyle: "beveled", fillColor: [0.75, 0.75, 0.75], value: "" });

    // The form: its fonts, no reliance on /NeedAppearances, and a real appearance for every widget.
    const form = acro(doc);
    expect(form.get("NeedAppearances").isNull()).toBe(true);
    expect(form.get("DA").asString()).toContain("Tf");
    expect(keysOf(form.get("DR", "Font")).sort()).toEqual(["Cour", "Helv", "TiRo", "ZaDb"]);
    expect(form.get("SigFlags").asNumber() & 1).toBe(1);
    for (const id of ids) expect(object(doc, id).get("AP", "N").isDictionary()).toBe(true);
    // Check boxes have normal and pressed looks, each for on and off.
    const agree = object(doc, ids[5]);
    expect(keysOf(agree.get("AP", "N")).sort()).toEqual(["Agreed", "Off"]);
    expect(keysOf(agree.get("AP", "D")).sort()).toEqual(["Agreed", "Off"]);
    expect(agree.get("AP", "N", "Agreed").readStream().asString()).toContain("/ZaDb");
    // The border styles MuPDF does not draw are drawn here; passwords are not shown.
    expect(stream(doc, ids[1])).toMatch(/\[3\] 0 d/);
    expect(stream(doc, ids[3])).toContain("(*******)");
    expect(stream(doc, ids[3])).not.toContain("hunter2");
    expect(stream(doc, ids[15])).toContain("0.6 0.757 0.855 rg");

    const before = render(doc, 0, 1.5);
    expect(matchesGolden("form-edit-types", before)).toBe(true);
    for (const item of SHOWCASE) expect(ink(before, item.bounds, 1.5), "ink in " + item.props!.name).toBeGreaterThan(10);

    // Filling in, as the engine does it, through MuPDF's own widget API.
    fill(doc, 0, ids[0], (w) => w.setTextValue("Grace Hopper"));
    fill(doc, 0, ids[2], (w) => w.setTextValue("One\nTwo"));
    fill(doc, 0, ids[10], (w) => w.toggle());
    fill(doc, 0, ids[5], (w) => w.toggle());
    fill(doc, 0, ids[11], (w) => w.toggle());
    fill(doc, 0, ids[14], (w) => w.setChoiceValue("Red"));
    fill(doc, 0, ids[15], (w) => w.setChoiceValue("Fig"));
    // MuPDF has drawn what it filled in with plain borders: the looks set here are put back.
    expect(stream(doc, ids[2])).not.toContain("0.5 g");
    redrawFields(doc, 0);
    expect(stream(doc, ids[2])).toContain("0.5 g");
    expect(stream(doc, ids[15])).toContain("0.6 0.757 0.855 rg");
    const after = formFields(doc, 0);
    expect(after[0].value).toBe("Grace Hopper");
    expect(after[2].value).toBe("One\nTwo");
    expect(after[10]).toMatchObject({ on: true, value: "Yes" });
    expect(after[5]).toMatchObject({ on: false, value: "Off" });
    // Turning one radio button on turns the others off.
    expect(after.slice(11, 14).map((f) => [f.value, f.on])).toEqual([["S", true], ["S", false], ["S", false]]);
    expect(after[14].value).toBe("Red");
    expect(after[15].value).toBe("Fig");

    const filled = render(doc, 0, 1.5);
    for (const i of [0, 2, 5, 10, 11, 12, 14, 15]) expect(changed(before, filled, SHOWCASE[i].bounds, 1.5), "picture of " + SHOWCASE[i].props!.name).toBeGreaterThan(5);
    for (const i of [1, 3, 4, 6, 7, 8, 9, 13, 16, 17, 18]) expect(changed(before, filled, SHOWCASE[i].bounds, 1.5), "picture of " + SHOWCASE[i].props!.name).toBe(0);
    expect(matchesGolden("form-edit-filled", filled)).toBe(true);
    checkTree(doc);

    const again = saved(doc);
    checkTree(again);
    expect(formFields(again, 0)).toEqual(after);
    expect(matchesGolden("form-edit-filled", render(again, 0, 1.5))).toBe(true);
    expect(allFields(again).map((f) => [f.page, f.id, f.name, f.type, f.tabIndex, f.calculated])).toEqual(after.map((f) => [0, f.id, f.name, f.type, f.tabIndex, false]));
  });

  it("makes up names, with the first number not in use", () => {
    const doc = blank();
    const types = ["text", "checkbox", "radio", "combo", "list", "button", "signature"] as const;
    const at = (i: number): Rect => [40, 40 + i * 30, 140, 60 + i * 30];
    addFields(doc, 0, types.map((type, i) => ({ type, bounds: at(i) })));
    expect(names(doc)).toEqual(["Text1", "Check Box1", "Group1", "Dropdown1", "List Box1", "Button1", "Signature1"]);
    addFields(doc, 0, [
      { type: "text", bounds: at(8), props: { name: "Text3" } },
      { type: "text", bounds: at(9) },
      { type: "text", bounds: at(10) },
      { type: "radio", bounds: at(11) },
      { type: "radio", bounds: at(12), props: { name: "Group1" } },
      { type: "radio", bounds: at(13), props: { name: "Group1" } },
    ]);
    expect(names(doc).slice(7)).toEqual(["Text3", "Text2", "Text4", "Group2", "Group1", "Group1"]);
    // Radio buttons of one group are told apart by values made up when not given.
    expect(formFields(doc, 0).filter((f) => f.name === "Group1").map((f) => f.exportValue)).toEqual(["Choice1", "Choice2", "Choice3"]);
    checkTree(doc);
    checkTree(saved(doc));
  });

  it("builds and joins a hierarchy from dotted names", () => {
    const doc = blank();
    const box = (i: number): Rect => [40, 40 + i * 30, 240, 60 + i * 30];
    addFields(doc, 0, [
      { type: "text", bounds: box(0), props: { name: "address.street" } },
      { type: "text", bounds: box(1), props: { name: "address.city" } },
      { type: "checkbox", bounds: box(2), props: { name: "address.billing.same" } },
    ]);
    addFields(doc, 0, [{ type: "text", bounds: box(3), props: { name: "address.billing.street" } }]);
    checkTree(doc);
    const top = items(acro(doc).get("Fields"));
    expect(top.length).toBe(1);
    expect(top[0].get("T").asString()).toBe("address");
    expect(items(top[0].get("Kids")).map((k) => k.get("T").asString())).toEqual(["street", "city", "billing"]);
    expect(items(top[0].get("Kids"))[2].get("Kids").length).toBe(2);
    expect(names(doc)).toEqual(["address.street", "address.city", "address.billing.same", "address.billing.street"]);
    expect(live(doc, 0, (widgets) => widgets.map((w) => w.getName()))).toEqual(names(doc));

    // A field cannot hold fields, and a group cannot be a field.
    expect(() => addFields(doc, 0, [{ type: "text", bounds: box(5), props: { name: "address.city.zip" } }])).toThrow(/"address.city" is a field/);
    expect(() => addFields(doc, 0, [{ type: "text", bounds: box(5), props: { name: "address.billing" } }])).toThrow(/group of fields/);
    expect(() => addFields(doc, 0, [{ type: "text", bounds: box(5), props: { name: "a" } }, { type: "text", bounds: box(6), props: { name: "a.b" } }])).toThrow(/"a" is a field/);
    expect(() => addFields(doc, 0, [{ type: "text", bounds: box(5), props: { name: "bad..name" } }])).toThrow(/field name/);
    expect(() => addFields(doc, 0, [{ type: "text", bounds: [10, 10, 10, 40] }])).toThrow(/must have a width and a height/);
    expect(() => addFields(doc, 3, [{ type: "text", bounds: box(5) }])).toThrow(/out of range/);
    expect(() => addFields(doc, 0, [{ type: "button", bounds: box(5), props: { caption: "中" } }])).toThrow(/cannot write/);
    // Nothing of a refused call is left behind.
    expect(names(doc).length).toBe(4);
    checkTree(doc);
    checkTree(saved(doc));
  });

  it("joins radio buttons to a group, and keeps one on at most", () => {
    const doc = blank();
    const odd = "Été #1/a b";
    const [a, b] = addFields(doc, 0, [
      { type: "radio", bounds: [40, 40, 60, 60], props: { name: "plan", exportValue: "Free", required: true } },
      { type: "radio", bounds: [70, 40, 90, 60], props: { name: "plan", exportValue: "Pro" } },
    ]);
    // A later call joins the same group; settings of the field given then are the group's already.
    const [c] = addFields(doc, 0, [{ type: "radio", bounds: [100, 40, 120, 60], props: { name: "plan", exportValue: odd, required: false, tooltip: "ignored" } }]);
    checkTree(doc);
    const fields = acro(doc).get("Fields");
    expect(fields.length).toBe(1);
    const group = fields.get(0);
    expect(items(group.get("Kids")).map((k) => k.asIndirect())).toEqual([a, b, c]);
    expect(group.get("Ff").asNumber() & (1 << 15)).toBeTruthy();
    expect(formFields(doc, 0).map((f) => [f.name, f.exportValue, f.on, f.required, f.tooltip])).toEqual([
      ["plan", "Free", false, true, ""],
      ["plan", "Pro", false, true, ""],
      ["plan", odd, false, true, ""],
    ]);
    const before = render(doc, 0);
    fill(doc, 0, c, (w) => w.toggle());
    expect(formFields(doc, 0).map((f) => [f.on, f.value])).toEqual([[false, odd], [false, odd], [true, odd]]);
    const one = render(doc, 0);
    expect(changed(before, one, [100, 40, 120, 60])).toBeGreaterThan(5);
    expect(changed(before, one, [40, 40, 90, 60])).toBe(0);
    fill(doc, 0, a, (w) => w.toggle());
    expect(formFields(doc, 0).map((f) => f.on)).toEqual([true, false, false]);
    const two = render(doc, 0);
    expect(changed(two, before, [100, 40, 120, 60])).toBe(0);
    expect(changed(two, before, [40, 40, 60, 60])).toBeGreaterThan(5);
    const again = saved(doc);
    checkTree(again);
    expect(formFields(again, 0).map((f) => [f.exportValue, f.on])).toEqual([["Free", true], ["Pro", false], [odd, false]]);

    expect(() => addFields(doc, 0, [{ type: "radio", bounds: [130, 40, 150, 60], props: { name: "plan", exportValue: "Off" } }])).toThrow(/export value/);
    expect(() => addFields(doc, 0, [{ type: "checkbox", bounds: [130, 40, 150, 60], props: { name: "plan" } }])).toThrow(/another kind/);
  });

  it("makes a field named as another of its type one more widget of it", () => {
    const doc = blank(2);
    const [first] = addFields(doc, 0, [{ type: "text", bounds: [40, 40, 240, 64], props: { name: "total", defaultValue: "12", tooltip: "Sum" } }]);
    updateField(doc, 0, first, { calculation: { kind: "custom", script: "c()" } });
    // The field that was its own widget becomes a field with several; ids stay, and so does its place in /CO.
    const [second] = addFields(doc, 1, [{ type: "text", bounds: [40, 40, 240, 64], props: { name: "total", textColor: [1, 0, 0], maxLength: 3 } }]);
    const [third] = addFields(doc, 1, [{ type: "text", bounds: [40, 80, 240, 104], props: { name: "total" } }]);
    checkTree(doc);
    expect(acro(doc).get("Fields").length).toBe(1);
    expect(formFields(doc, 0)[0].id).toBe(first);
    expect(calculationOrder(doc)).toEqual(["total"]);
    const field = object(doc, first).get("Parent");
    expect(items(field.get("Kids")).map((k) => k.asIndirect())).toEqual([first, second, third]);
    expect(field.get("V").asString()).toBe("12");
    expect(object(doc, first).get("V").isNull()).toBe(true);
    // Each has its own look; the value, tooltip and limits are the field's.
    expect(formFields(doc, 1).map((f) => [f.name, f.value, f.tooltip, f.textColor, f.maxLength, f.calculation!.kind])).toEqual([
      ["total", "12", "Sum", [1, 0, 0], 0, "custom"],
      ["total", "12", "Sum", [0, 0, 0], 0, "custom"],
    ]);
    expect(stream(doc, second)).toContain("(12)");
    // Filling one in fills them all.
    fill(doc, 0, first, (w) => w.setTextValue("99"));
    redrawFields(doc, 1);
    expect(formFields(doc, 1).map((f) => f.value)).toEqual(["99", "99"]);
    expect(stream(doc, second)).toContain("(99)");
    expect(allFields(doc).map((f) => [f.page, f.name, f.calculated])).toEqual([[0, "total", true], [1, "total", true], [1, "total", true]]);

    expect(() => addFields(doc, 0, [{ type: "combo", bounds: [40, 120, 240, 144], props: { name: "total" } }])).toThrow(/another kind/);
    const [sign] = addFields(doc, 0, [{ type: "signature", bounds: [40, 200, 240, 250], props: { name: "sig" } }]);
    expect(() => addFields(doc, 1, [{ type: "signature", bounds: [40, 200, 240, 250], props: { name: "sig" } }])).toThrow(/one place only/);
    expect(() => duplicateField(doc, 0, sign, [1])).toThrow(/cannot copy/);
    checkTree(saved(doc));
  });
});

describe("the sample form", () => {
  it("reads its fields, adds to them and changes them", () => {
    const doc = formPdf();
    const fields = formFields(doc, 0);
    expect(fields.map((f) => [f.name, f.type])).toEqual([
      ["name", "text"], ["notes", "text"], ["agree", "checkbox"], ["size", "radio"], ["size", "radio"], ["colour", "combo"], ["locked", "text"],
    ]);
    const liveBounds = live(doc, 0, (widgets) => widgets.map((w) => [w.getObject().asIndirect(), w.getBounds()] as const));
    expect(fields.map((f) => f.id)).toEqual(liveBounds.map(([id]) => id));
    fields.forEach((f, i) => f.bounds.forEach((v, k) => expect(v).toBeCloseTo(liveBounds[i][1][k], 2)));
    expect(fields[0]).toMatchObject({
      borderColor: [0, 0, 0], fillColor: [0.95, 0.95, 1], borderWidth: 1, borderStyle: "solid", textFont: "sans", textSize: 11, textColor: [0, 0, 0],
      visibility: "visible", rotation: 0, value: "", multiline: false, align: "left", required: false, readOnly: false, tooltip: "",
    });
    expect(fields[1].multiline).toBe(true);
    expect(fields[2]).toMatchObject({ exportValue: "Yes", on: false, value: "Off", checkStyle: "check" });
    expect(fields.slice(3, 5).map((f) => f.exportValue)).toEqual(["S", "L"]);
    expect(fields[5]).toMatchObject({ value: "Red", options: [{ label: "Red", value: "Red" }, { label: "Green", value: "Green" }, { label: "Blue", value: "Blue" }], editable: false });
    expect(fields[6]).toMatchObject({ readOnly: true, value: "cannot change" });
    expect(allFields(doc).map((f) => f.name)).toEqual(fields.map((f) => f.name));
    expect(tabOrder(doc, 0)).toEqual({ order: "manual", ids: fields.map((f) => f.id) });

    const [text, medium, shared] = addFields(doc, 0, [
      { type: "text", bounds: [420, 94, 580, 116], props: { defaultValue: "new" } },
      { type: "radio", bounds: [220, 278, 236, 294], props: { name: "size", exportValue: "M", fillColor: [0.95, 0.95, 1] } },
      { type: "text", bounds: [420, 130, 580, 152], props: { name: "name", fillColor: [1, 0.95, 0.9] } },
    ]);
    expect(byName(doc, "Text1").id).toBe(text);
    // The file's own fields keep their ids, also the one that now has two widgets.
    expect(formFields(doc, 0).slice(0, 7).map((f) => [f.id, f.name])).toEqual(fields.map((f) => [f.id, f.name]));
    expect(formFields(doc, 0).filter((f) => f.name === "name").map((f) => f.id)).toEqual([fields[0].id, shared]);
    // The file relied on /NeedAppearances for its own fields: now each has a real appearance, and it no longer asks.
    expect(acro(doc).get("NeedAppearances").isNull()).toBe(true);
    checkTree(doc);

    updateField(doc, 0, fields[0].id, { borderStyle: "dashed", borderWidth: 2, textColor: [0, 0, 0.8], tooltip: "Your name" });
    updateField(doc, 0, fields[1].id, { name: "remarks.notes", textFont: "serif" });
    updateField(doc, 0, fields[5].id, { options: [{ label: "Crimson", value: "Red" }, { label: "Teal", value: "t" }], fillColor: null });
    deleteFields(doc, 0, [fields[6].id]);
    fill(doc, 0, fields[0].id, (w) => w.setTextValue("Ada"));
    fill(doc, 0, fields[3].id, (w) => w.toggle());
    fill(doc, 0, medium, (w) => w.toggle());
    redrawFields(doc, 0);
    checkTree(doc);
    const now = formFields(doc, 0);
    expect(now.map((f) => f.name)).toEqual(["name", "remarks.notes", "agree", "size", "size", "colour", "Text1", "size", "name"]);
    expect(now.filter((f) => f.name === "size").map((f) => [f.exportValue, f.on, f.value])).toEqual([["S", false, "M"], ["L", false, "M"], ["M", true, "M"]]);
    expect(now.filter((f) => f.name === "name").map((f) => [f.value, f.tooltip, f.borderStyle, f.fillColor])).toEqual([
      ["Ada", "Your name", "dashed", [0.95, 0.95, 1]],
      ["Ada", "Your name", "solid", [1, 0.95, 0.9]],
    ]);
    expect(stream(doc, shared)).toContain("(Ada)");
    // The drop-down shows the label of the value it holds.
    expect(stream(doc, fields[5].id)).toContain("(Crimson)");
    expect(matchesGolden("form-edit-sample", render(doc, 0, 1.5))).toBe(true);

    const again = saved(doc);
    checkTree(again);
    expect(formFields(again, 0)).toEqual(now);
  });
});

describe("changing fields", () => {
  const at = (i: number): Rect => [40, 40 + i * 40, 240, 64 + i * 40];
  const make = () => {
    const doc = blank(2);
    const ids = addFields(doc, 0, [
      { type: "text", bounds: at(0), props: { name: "t", defaultValue: "abc" } },
      { type: "checkbox", bounds: [40, 80, 60, 100], props: { name: "c", checkedByDefault: true } },
      { type: "radio", bounds: [40, 120, 60, 140], props: { name: "r", exportValue: "one", checkedByDefault: true } },
      { type: "radio", bounds: [70, 120, 90, 140], props: { name: "r", exportValue: "two" } },
      { type: "combo", bounds: at(3), props: { name: "d", options: [{ label: "B", value: "B" }, { label: "A", value: "A" }] } },
      { type: "list", bounds: [40, 200, 240, 260], props: { name: "l", options: [{ label: "x", value: "x" }] } },
      { type: "button", bounds: at(6), props: { name: "b" } },
      { type: "signature", bounds: at(7), props: { name: "s" } },
    ]);
    return { doc, ids };
  };
  const get = (doc: Doc, id: number) => formFields(doc, 0).find((f) => f.id === id)!;

  /** Sets each setting on its own, and checks that it and nothing else changed. */
  function each(doc: Doc, id: number, patch: Partial<FieldProps>): void {
    for (const [key, value] of Object.entries(patch)) {
      const before = get(doc, id) as unknown as Record<string, unknown>;
      updateField(doc, 0, id, { [key]: value });
      const after = get(doc, id) as unknown as Record<string, unknown>;
      expect(after[key], key).toEqual(value);
      for (const other of Object.keys(before)) if (other !== key && !(key === "exportValue" && other === "value")) expect(after[other], key + " changed " + other).toEqual(before[other]);
      expect(object(doc, id).get("AP", "N").isDictionary()).toBe(true);
    }
    checkTree(doc);
  }

  it("sets every setting of every type", () => {
    const { doc, ids } = make();
    const [t, c, r1, r2, d, l, b, s] = ids;
    each(doc, t, {
      tooltip: "Tip", required: true, readOnly: true, bounds: [300, 50, 500, 120], rotation: 180, borderColor: [1, 0, 0], borderWidth: 3, borderStyle: "beveled",
      fillColor: [0.9, 0.9, 0.9], textFont: "mono", textSize: 0, textColor: [0, 0.5, 0], align: "right", defaultValue: "dflt", multiline: true, password: true,
      maxLength: 12, comb: true, scroll: false,
    });
    for (const visibility of ["hidden", "no-print", "print-only", "visible"] as const) each(doc, t, { visibility });
    each(doc, t, { borderColor: null, fillColor: null, textFont: "serif", rotation: 0, maxLength: 0, defaultValue: "", tooltip: "", borderStyle: "underline" });
    // The value typed is not touched by any of it.
    expect(get(doc, t).value).toBe("abc");

    each(doc, c, { checkStyle: "star", exportValue: "On", checkedByDefault: false, textColor: [0, 0, 1], textSize: 10, borderStyle: "inset", bounds: [40, 80, 70, 110] });
    expect(get(doc, c)).toMatchObject({ on: true, value: "On" });
    expect(keysOf(object(doc, c).get("AP", "N")).sort()).toEqual(["Off", "On"]);
    each(doc, r2, { checkStyle: "square", exportValue: "deux", checkedByDefault: true, fillColor: [1, 1, 0.8] });
    expect([get(doc, r1), get(doc, r2)].map((f) => [f.exportValue, f.on, f.value, f.checkedByDefault])).toEqual([["one", true, "one", false], ["deux", false, "one", true]]);
    each(doc, r1, { exportValue: "un" });
    expect([get(doc, r1), get(doc, r2)].map((f) => [f.on, f.value])).toEqual([[true, "un"], [false, "un"]]);
    // Settings of the group show on each of its buttons.
    updateField(doc, 0, r1, { tooltip: "Both", required: true });
    expect(get(doc, r2)).toMatchObject({ tooltip: "Both", required: true });

    each(doc, d, { options: [{ label: "Two", value: "2" }, { label: "One", value: "1" }], editable: true, defaultValue: "1", textFont: "serif" });
    updateField(doc, 0, d, { sort: true });
    expect(get(doc, d)).toMatchObject({ sort: true, options: [{ label: "One", value: "1" }, { label: "Two", value: "2" }] });
    each(doc, l, { options: [{ label: "p", value: "p" }, { label: "q", value: "Q" }], multiSelect: true, defaultValue: "Q", borderStyle: "dashed" });

    each(doc, b, { caption: "Go »", textFont: "mono", textSize: 9, borderStyle: "solid", fillColor: [1, 0.8, 0.8] });
    for (const action of [
      { kind: "print" }, { kind: "reset" }, { kind: "page", page: 1 }, { kind: "uri", uri: "mailto:someone@example.com" }, { kind: "custom", script: "app.alert(1)" }, { kind: "none" },
    ] as const) each(doc, b, { action });
    expect(object(doc, b).get("AP", "D").isStream()).toBe(true);
    each(doc, s, { tooltip: "Sign", borderStyle: "dashed", fillColor: [0.9, 0.9, 1], bounds: [300, 300, 500, 360] });
    expect(stream(doc, s)).toMatch(/\[3\] 0 d[\s\S]* re\nS/);

    // Settings of other types are ignored, not stored.
    updateField(doc, 0, c, { caption: "no", multiline: true, options: [{ label: "a", value: "a" }] });
    expect(get(doc, c).caption).toBeUndefined();
    expect(object(doc, c).get("Opt").isNull()).toBe(true);

    const before = formFields(doc, 0);
    expect(() => updateField(doc, 0, t, { tooltip: "changed", textSize: -1 })).toThrow(/text size/);
    expect(() => updateField(doc, 0, t, { tooltip: "changed", borderColor: [2, 0, 0] })).toThrow(/Color/);
    expect(() => updateField(doc, 0, t, { rotation: 45 as never })).toThrow(/rotate/);
    expect(() => updateField(doc, 0, t, { bounds: [0, 0, 0, 0] })).toThrow(/width and a height/);
    expect(() => updateField(doc, 0, c, { exportValue: "Off" })).toThrow(/export value/);
    expect(() => updateField(doc, 0, b, { action: { kind: "uri", uri: "javascript:alert(1)" } })).toThrow(/web and mail/);
    expect(() => updateField(doc, 0, b, { action: { kind: "page", page: 9 } })).toThrow(/out of range/);
    expect(() => updateField(doc, 0, 99999, { tooltip: "x" })).toThrow(/no longer exists/);
    expect(() => updateField(doc, 1, t, { tooltip: "x" })).toThrow(/no longer exists/);
    expect(formFields(doc, 0)).toEqual(before);

    const again = saved(doc);
    checkTree(again);
    expect(formFields(again, 0)).toEqual(before);
  });

  it("moves a field to its new name, and a radio button's whole group", () => {
    const { doc, ids } = make();
    const [t, c, r1, r2] = ids;
    updateField(doc, 0, t, { name: "form.person.first" });
    updateField(doc, 0, c, { name: "form.person.ok" });
    checkTree(doc);
    expect(get(doc, t).name).toBe("form.person.first");
    expect(live(doc, 0, (widgets) => widgets.find((w) => w.getObject().asIndirect() === t)!.getName())).toBe("form.person.first");
    expect(items(acro(doc).get("Fields")).map((f) => f.get("T").asString())).toEqual(["r", "d", "l", "b", "s", "form"]);
    // Renaming one radio button renames the group.
    updateField(doc, 0, r2, { name: "form.choice" });
    expect([get(doc, r1).name, get(doc, r2).name]).toEqual(["form.choice", "form.choice"]);
    expect([get(doc, r1).on, get(doc, r1).value]).toEqual([true, "one"]);
    checkTree(doc);
    // Moving the last field out of a group removes the group.
    updateField(doc, 0, t, { name: "first" });
    updateField(doc, 0, c, { name: "ok.ok" });
    checkTree(doc);
    expect(items(acro(doc).get("Fields")).map((f) => f.get("T").asString())).toEqual(["d", "l", "b", "s", "form", "first", "ok"]);
    expect(names(doc).slice(0, 4)).toEqual(["first", "ok.ok", "form.choice", "form.choice"]);
    // A field can become a group of its own name.
    updateField(doc, 0, t, { name: "first.name" });
    expect(get(doc, t).name).toBe("first.name");
    checkTree(doc);
    // The same name again changes nothing; a name in use, or under a field, is refused.
    updateField(doc, 0, t, { name: "first.name" });
    expect(() => updateField(doc, 0, t, { name: "d" })).toThrow(/already a field named "d"/);
    expect(() => updateField(doc, 0, t, { name: "form" })).toThrow(/already a field named "form"/);
    expect(() => updateField(doc, 0, t, { name: "d.inside" })).toThrow(/"d" is a field/);
    expect(() => updateField(doc, 0, t, { name: " " })).toThrow(/field name/);
    expect(get(doc, t).name).toBe("first.name");
    expect(get(doc, t).value).toBe("abc");
    checkTree(saved(doc));
  });

  it("keeps what a field had from the groups above it when it leaves them", () => {
    const doc = blank();
    const [id] = addFields(doc, 0, [{ type: "combo", bounds: at(0), props: { name: "g.pick", options: [{ label: "a", value: "a" }] } }]);
    // As other programs write it: the type and flags on the group.
    const field = object(doc, id);
    const group = field.get("Parent");
    for (const key of ["FT", "Ff"]) {
      group.put(key, field.get(key));
      field.delete(key);
    }
    expect(get(doc, id).type).toBe("combo");
    updateField(doc, 0, id, { name: "pick" });
    expect(get(doc, id)).toMatchObject({ type: "combo", name: "pick" });
    checkTree(doc);
  });
});

describe("deleting fields", () => {
  it("leaves the tree, the page and the calculation order clean", () => {
    const doc = blank(2);
    const box = (i: number): Rect => [40, 40 + i * 30, 140, 60 + i * 30];
    const [one, two, r1, r2, r3, s1, calc, keep] = addFields(doc, 0, [
      { type: "text", bounds: box(0), props: { name: "g.h.one" } },
      { type: "text", bounds: box(1), props: { name: "g.h.two" } },
      { type: "radio", bounds: box(2), props: { name: "g.pick", exportValue: "a" } },
      { type: "radio", bounds: box(3), props: { name: "g.pick", exportValue: "b", checkedByDefault: true } },
      { type: "radio", bounds: box(4), props: { name: "g.pick", exportValue: "c" } },
      { type: "text", bounds: box(5), props: { name: "shared" } },
      { type: "text", bounds: box(6), props: { name: "calc", calculation: { kind: "custom", script: "1" } } },
      { type: "text", bounds: box(7), props: { name: "keep", calculation: { kind: "custom", script: "2" } } },
    ]);
    const [s2] = addFields(doc, 1, [{ type: "text", bounds: box(0), props: { name: "shared" } }]);
    // Another annotation on the page is not touched.
    const link = doc.addObject({ Type: doc.newName("Annot"), Subtype: doc.newName("Link"), Rect: [0, 0, 10, 10] });
    doc.findPage(0).get("Annots").put(3, link);
    doc.findPage(0).get("Annots").push(object(doc, r2));
    checkTree(doc);
    expect(calculationOrder(doc)).toEqual(["calc", "keep"]);

    expect(() => deleteFields(doc, 0, [one, 99999])).toThrow(/no longer exists/);
    expect(() => deleteFields(doc, 0, [s2])).toThrow(/no longer exists/);
    expect(formFields(doc, 0).length).toBe(8);

    // The button that is on: the group's value goes back to Off.
    deleteFields(doc, 0, [r2]);
    checkTree(doc);
    expect(formFields(doc, 0).filter((f) => f.name === "g.pick").map((f) => [f.exportValue, f.on, f.value, f.checkedByDefault])).toEqual([["a", false, "Off", false], ["c", false, "Off", false]]);
    deleteFields(doc, 0, [r1, r3, one]);
    checkTree(doc);
    expect(names(doc)).toEqual(["g.h.two", "shared", "calc", "keep"]);
    // The last field under g.h: both groups go.
    deleteFields(doc, 0, [two, two]);
    checkTree(doc);
    expect(items(acro(doc).get("Fields")).map((f) => f.get("T").asString())).toEqual(["shared", "calc", "keep"]);
    deleteFields(doc, 0, [calc]);
    expect(calculationOrder(doc)).toEqual(["keep"]);
    // One widget of two: the field stays for the other.
    deleteFields(doc, 0, [s1]);
    checkTree(doc);
    expect(names(doc, 1)).toEqual(["shared"]);
    deleteFields(doc, 1, [s2]);
    deleteFields(doc, 0, [keep]);
    checkTree(doc);
    expect(acro(doc).get("Fields").length).toBe(0);
    expect(acro(doc).get("CO").isNull()).toBe(true);
    expect(items(doc.findPage(0).get("Annots")).map((a) => a.asIndirect())).toEqual([link.asIndirect()]);
    expect(allFields(doc)).toEqual([]);
    const again = saved(doc);
    checkTree(again);
    expect(allFields(again)).toEqual([]);
    // And fields can be added again.
    addFields(again, 0, [{ type: "text", bounds: box(0) }]);
    expect(names(again)).toEqual(["Text1"]);
  });
});

describe("copying a field to other pages", () => {
  it("makes fields of their own, or more widgets of the same field", () => {
    const doc = blank(4);
    const [amount, pick, check] = addFields(doc, 1, [
      {
        type: "text",
        bounds: [40, 40, 240, 64],
        props: {
          name: "sums.amount", tooltip: "Amount", required: true, textFont: "mono", textSize: 10, textColor: [0, 0, 0.5], align: "right", fillColor: [1, 1, 0.9], borderStyle: "dashed",
          defaultValue: "0", maxLength: 9, format: { kind: "custom", script: "fmt()" }, validation: { kind: "custom", script: "val()" }, calculation: { kind: "custom", script: "calc()" },
        },
      },
      { type: "radio", bounds: [40, 80, 60, 100], props: { name: "pick", exportValue: "yes" } },
      { type: "checkbox", bounds: [40, 120, 60, 140], props: { name: "ok", checkStyle: "cross", checkedByDefault: true } },
    ]);
    addFields(doc, 0, [{ type: "text", bounds: [300, 300, 400, 320], props: { name: "sums.amount_1" } }]);
    fill(doc, 1, amount, (w) => w.setTextValue("42"));

    const copies = duplicateField(doc, 1, amount, [0, 2, 3, 2]);
    expect(copies.length).toBe(3);
    checkTree(doc);
    const source = byName(doc, "sums.amount", 1);
    const made = [byName(doc, "sums.amount_1_2", 0), byName(doc, "sums.amount_3", 2), byName(doc, "sums.amount_4", 3)];
    expect(made.map((f) => f.id)).toEqual(copies);
    for (const copy of made) {
      // Everything but the name, the id and the value typed: a copy starts from the default.
      expect({ ...copy, id: 0, name: "", tabIndex: 0 }).toEqual({ ...source, id: 0, name: "", tabIndex: 0, value: "0" });
      expect(stream(doc, copy.id)).toMatch(/\[3\] 0 d/);
    }
    expect(calculationOrder(doc)).toEqual(["sums.amount", "sums.amount_1_2", "sums.amount_3", "sums.amount_4"]);
    expect(object(doc, copies[1]).get("AA", "K").isNull()).toBe(true);
    expect(object(doc, copies[1]).get("AA", "F", "JS").asString()).toBe("fmt()");

    // With the same name: more widgets of the one field, sharing its value.
    const [same] = duplicateField(doc, 1, amount, [2], { sameName: true });
    checkTree(doc);
    expect(formFields(doc, 2).map((f) => [f.id, f.name, f.value, f.tooltip])).toEqual([[copies[1], "sums.amount_3", "0", "Amount"], [same, "sums.amount", "42", "Amount"]]);
    expect(stream(doc, same)).toContain("(42)");
    expect(calculationOrder(doc).length).toBe(4);
    const radios = duplicateField(doc, 1, pick, [0, 2], { sameName: true });
    fill(doc, 0, radios[0], (w) => w.toggle());
    expect([formFields(doc, 0), formFields(doc, 1), formFields(doc, 2)].map((list) => list.find((f) => f.name === "pick")!.value)).toEqual(["yes", "yes", "yes"]);
    const [box] = duplicateField(doc, 1, check, [3]);
    expect(formFields(doc, 3).find((f) => f.id === box)).toMatchObject({ name: "ok_4", checkStyle: "cross", on: true, checkedByDefault: true, exportValue: "Yes" });
    checkTree(doc);

    expect(() => duplicateField(doc, 1, amount, [1])).toThrow(/already on that page/);
    expect(() => duplicateField(doc, 1, amount, [7])).toThrow(/out of range/);
    expect(() => duplicateField(doc, 0, amount, [2])).toThrow(/no longer exists/);
    checkTree(saved(doc));
  });
});

describe("tab order", () => {
  // Two lines of two, the second of the first line a little lower than the first; added out of order.
  const A: Rect = [40, 40, 140, 60];
  const B: Rect = [160, 46, 260, 66];
  const C: Rect = [40, 100, 140, 120];
  const D: Rect = [160, 100, 260, 120];

  for (const rotate of [0, 90] as const) {
    it("follows rows, columns or the page's list" + (rotate ? " on a turned page" : ""), () => {
      const doc = blank(1, LETTER, rotate);
      const [d, a] = addFields(doc, 0, [{ type: "text", bounds: D, props: { name: "D" } }, { type: "checkbox", bounds: A, props: { name: "A" } }]);
      const link = doc.addObject({ Type: doc.newName("Annot"), Subtype: doc.newName("Link"), Rect: [0, 0, 10, 10] });
      doc.findPage(0).get("Annots").push(link);
      const [c, b] = addFields(doc, 0, [{ type: "text", bounds: C, props: { name: "C" } }, { type: "button", bounds: B, props: { name: "B" } }]);
      const annots = () => items(doc.findPage(0).get("Annots")).map((x) => x.asIndirect());
      const tabs = () => doc.findPage(0).get("Tabs");

      // With nothing said, the order of the page's list.
      expect(tabs().isNull()).toBe(true);
      expect(tabOrder(doc, 0)).toEqual({ order: "manual", ids: [d, a, c, b] });
      expect(names(doc)).toEqual(["D", "A", "C", "B"]);

      setTabOrder(doc, 0, "rows");
      expect(tabs().asName()).toBe("R");
      expect(tabOrder(doc, 0)).toEqual({ order: "rows", ids: [a, b, c, d] });
      expect(formFields(doc, 0).map((f) => [f.name, f.tabIndex])).toEqual([["A", 0], ["B", 1], ["C", 2], ["D", 3]]);
      expect(allFields(doc).map((f) => [f.name, f.tabIndex])).toEqual([["A", 0], ["B", 1], ["C", 2], ["D", 3]]);

      setTabOrder(doc, 0, "columns");
      expect(tabs().asName()).toBe("C");
      expect(tabOrder(doc, 0)).toEqual({ order: "columns", ids: [a, c, b, d] });
      expect(names(doc)).toEqual(["A", "C", "B", "D"]);
      // Neither touches the page's list.
      expect(annots()).toEqual([d, a, link.asIndirect(), c, b]);

      // An order of one's own: the widgets change places in the list, around what else is in it.
      setTabOrder(doc, 0, "manual", [b, a]);
      expect(tabs().asName()).toBe("A");
      expect(annots()).toEqual([b, a, link.asIndirect(), d, c]);
      expect(tabOrder(doc, 0)).toEqual({ order: "manual", ids: [b, a, d, c] });
      expect(formFields(doc, 0).map((f) => [f.name, f.tabIndex])).toEqual([["B", 0], ["A", 1], ["D", 2], ["C", 3]]);
      setTabOrder(doc, 0, "manual", [c, d, a, b]);
      expect(annots()).toEqual([c, d, link.asIndirect(), a, b]);
      // Without ids, the list as it is.
      setTabOrder(doc, 0, "rows");
      setTabOrder(doc, 0, "manual");
      expect(tabOrder(doc, 0)).toEqual({ order: "manual", ids: [c, d, a, b] });

      expect(() => setTabOrder(doc, 0, "manual", [a, a])).toThrow(/only one time/);
      expect(() => setTabOrder(doc, 0, "manual", [a, 99999])).toThrow(/no longer exists/);
      expect(() => setTabOrder(doc, 0, "diagonal" as never)).toThrow(/Select rows/);
      expect(annots()).toEqual([c, d, link.asIndirect(), a, b]);
      checkTree(doc);
      const again = saved(doc);
      expect(tabOrder(again, 0).order).toBe("manual");
      expect(names(again)).toEqual(["C", "D", "A", "B"]);
      // A file that says structure order, or nothing, is read in the order of the list too.
      again.findPage(0).put("Tabs", again.newName("S"));
      expect(tabOrder(again, 0).order).toBe("manual");
      expect(names(again)).toEqual(["C", "D", "A", "B"]);
    });
  }
});

describe("scripts", () => {
  /** Stands in for the script module: scripts are a word and what was asked. */
  const calls: object[] = [];
  const stub: ScriptHooks = {
    read: (aa) => ({
      format: aa.format?.startsWith("FMT ") ? { kind: "date", pattern: aa.format.slice(4) } : aa.format !== undefined ? { kind: "custom", script: aa.format } : { kind: "none" },
      validation: aa.validate !== undefined ? { kind: "range", min: Number(aa.validate.slice(4)), max: null } : { kind: "none" },
      calculation: aa.calculate !== undefined ? { kind: "formula", formula: aa.calculate.slice(5) } : { kind: "none" },
    }),
    write: (spec) => {
      calls.push(spec);
      const out: ReturnType<ScriptHooks["write"]> = {};
      if (spec.format) {
        out.format = spec.format.kind === "date" ? "FMT " + spec.format.pattern : null;
        out.keystroke = spec.format.kind === "date" ? "KEY " + spec.format.pattern : null;
      }
      if (spec.validation) out.validate = spec.validation.kind === "range" ? "MIN " + spec.validation.min : null;
      if (spec.calculation) out.calculate = spec.calculation.kind === "formula" ? "CALC " + spec.calculation.formula : null;
      return out;
    },
  };
  const box = (i: number): Rect => [40, 40 + i * 30, 240, 60 + i * 30];
  const script = (doc: Doc, id: number, key: string) => {
    const action = object(doc, id).get("AA", key);
    return action.isNull() ? null : [action.get("S").asName(), action.get("JS").asString()];
  };

  it("are written and read through the hooks, and keep the calculation order", () => {
    useScripts(stub);
    calls.length = 0;
    const doc = blank();
    const [price, total, tax, when, pick] = addFields(doc, 0, [
      { type: "text", bounds: box(0), props: { name: "price", validation: { kind: "range", min: 0, max: null } } },
      { type: "text", bounds: box(1), props: { name: "total", calculation: { kind: "formula", formula: "price * 2" } } },
      { type: "text", bounds: box(2), props: { name: "tax", calculation: { kind: "formula", formula: "total / 5" } } },
      { type: "text", bounds: box(3), props: { name: "when", format: { kind: "date", pattern: "yyyy-mm-dd" } } },
      { type: "combo", bounds: box(4), props: { name: "pick", options: [{ label: "1", value: "1" }], calculation: { kind: "formula", formula: "price" } } },
      { type: "checkbox", bounds: box(5), props: { name: "box", calculation: { kind: "formula", formula: "ignored" } } },
    ]);
    // Each call carries only what was asked, and none is made for a type that has no scripts.
    expect(calls).toEqual([
      { validation: { kind: "range", min: 0, max: null } },
      { calculation: { kind: "formula", formula: "price * 2" } },
      { calculation: { kind: "formula", formula: "total / 5" } },
      { format: { kind: "date", pattern: "yyyy-mm-dd" } },
      { calculation: { kind: "formula", formula: "price" } },
    ]);
    expect(script(doc, price, "V")).toEqual(["JavaScript", "MIN 0"]);
    expect(script(doc, total, "C")).toEqual(["JavaScript", "CALC price * 2"]);
    expect([script(doc, when, "K"), script(doc, when, "F")]).toEqual([["JavaScript", "KEY yyyy-mm-dd"], ["JavaScript", "FMT yyyy-mm-dd"]]);
    expect(byName(doc, "price")).toMatchObject({ format: { kind: "none" }, validation: { kind: "range", min: 0, max: null }, calculation: { kind: "none" } });
    expect(byName(doc, "total").calculation).toEqual({ kind: "formula", formula: "price * 2" });
    expect(byName(doc, "when").format).toEqual({ kind: "date", pattern: "yyyy-mm-dd" });
    expect(byName(doc, "pick").calculation).toEqual({ kind: "formula", formula: "price" });
    expect(byName(doc, "box").calculation).toBeUndefined();
    expect(allFields(doc).map((f) => f.calculated)).toEqual([false, true, true, false, true, false]);

    expect(calculationOrder(doc)).toEqual(["total", "tax", "pick"]);
    setCalculationOrder(doc, ["tax", "pick", "total"]);
    expect(calculationOrder(doc)).toEqual(["tax", "pick", "total"]);
    for (const wrong of [["tax", "pick"], ["tax", "pick", "total", "price"], ["tax", "tax", "total"], ["tax", "pick", "nobody"]]) {
      expect(() => setCalculationOrder(doc, wrong)).toThrow(/same fields/);
    }
    // A field given a calculation goes to the end; one that loses it leaves; changing one keeps its place.
    updateField(doc, 0, price, { calculation: { kind: "formula", formula: "1" } });
    updateField(doc, 0, tax, { calculation: { kind: "formula", formula: "total / 4" } });
    expect(calculationOrder(doc)).toEqual(["tax", "pick", "total", "price"]);
    updateField(doc, 0, pick, { calculation: { kind: "none" } });
    expect(calculationOrder(doc)).toEqual(["tax", "total", "price"]);
    expect(script(doc, pick, "C")).toBeNull();
    expect(object(doc, pick).get("AA").isNull()).toBe(true);
    // What the hooks leave undefined stays; null removes.
    updateField(doc, 0, price, { format: { kind: "date", pattern: "d" } });
    expect([script(doc, price, "V"), script(doc, price, "C"), script(doc, price, "F")]).toEqual([["JavaScript", "MIN 0"], ["JavaScript", "CALC 1"], ["JavaScript", "FMT d"]]);
    updateField(doc, 0, price, { format: { kind: "none" }, validation: { kind: "none" } });
    expect([script(doc, price, "V"), script(doc, price, "K"), script(doc, price, "F"), script(doc, price, "C")]).toEqual([null, null, null, ["JavaScript", "CALC 1"]]);
    // A rename keeps the place in the order, under the new name.
    updateField(doc, 0, total, { name: "sums.total" });
    expect(calculationOrder(doc)).toEqual(["tax", "sums.total", "price"]);
    checkTree(doc);

    const again = saved(doc);
    checkTree(again);
    expect(calculationOrder(again)).toEqual(["tax", "sums.total", "price"]);
    expect(byName(again, "tax").calculation).toEqual({ kind: "formula", formula: "total / 4" });
    // Without hooks, whatever script is there is reported as it is.
    useScripts(null);
    expect(byName(again, "tax")).toMatchObject({ calculation: { kind: "custom", script: "CALC total / 4" }, format: { kind: "none" }, validation: { kind: "none" } });
    expect(byName(again, "when").format).toEqual({ kind: "custom", script: "FMT yyyy-mm-dd" });
    expect(() => updateField(again, 0, tax, { format: { kind: "date", pattern: "d" } })).toThrow(/custom scripts/);
    updateField(again, 0, tax, { validation: { kind: "custom", script: "ok()" }, calculation: { kind: "none" } });
    expect(byName(again, "tax")).toMatchObject({ validation: { kind: "custom", script: "ok()" }, calculation: { kind: "none" } });
    expect(calculationOrder(again)).toEqual(["sums.total", "price"]);
  });
});

describe("turned and cropped pages", () => {
  const TEXT: Rect = [50, 60, 250, 90];
  const CHECK: Rect = [50, 110, 74, 134];
  const BUTTON: Rect = [100, 106, 250, 138];
  const LIST: Rect = [50, 150, 250, 200];
  const fields = (): NewField[] => [
    { type: "text", bounds: TEXT, props: { name: "t", defaultValue: "Upright text", fillColor: [0.9, 0.95, 1], borderStyle: "dashed" } },
    { type: "checkbox", bounds: CHECK, props: { name: "c", checkedByDefault: true } },
    { type: "button", bounds: BUTTON, props: { name: "b", caption: "Press" } },
    { type: "list", bounds: LIST, props: { name: "l", options: [{ label: "First", value: "1" }, { label: "Second", value: "2" }], defaultValue: "2" } },
  ];
  const upright = () => {
    const doc = blank();
    addFields(doc, 0, fields());
    return render(doc, 0, 2);
  };

  for (const rotate of [90, 180, 270] as const) {
    it("puts fields where they are asked and upright on a page turned " + rotate, () => {
      const doc = blank(1, LETTER, rotate);
      const ids = addFields(doc, 0, fields());
      const read = formFields(doc, 0);
      expect(read.map((f) => f.bounds)).toEqual([TEXT, CHECK, BUTTON, LIST]);
      expect(read.map((f) => f.rotation)).toEqual([0, 0, 0, 0]);
      // MuPDF, which knows the page, puts them at the same places.
      live(doc, 0, (widgets) => widgets.forEach((w, i) => w.getBounds().forEach((v, k) => expect(v).toBeCloseTo(read[i].bounds[k], 2))));
      expect(object(doc, ids[0]).get("MK", "R").asNumber()).toBe(rotate);
      // They look as they do on an upright page.
      const picture = render(doc, 0, 2);
      const plain = upright();
      for (const area of [TEXT, CHECK, BUTTON, LIST]) {
        expect(ink(picture, area, 2)).toBeGreaterThan(50);
        expect(changed(picture, plain, area, 2)).toBeLessThan(20);
      }
      if (rotate === 90) expect(matchesGolden("form-edit-turned-page", picture)).toBe(true);

      // Moving and turning.
      updateField(doc, 0, ids[0], { bounds: [300, 60, 330, 260], rotation: 90 });
      const moved = formFields(doc, 0)[0];
      expect(moved).toMatchObject({ bounds: [300, 60, 330, 260], rotation: 90 });
      expect(object(doc, ids[0]).get("MK", "R").asNumber()).toBe((rotate + 90) % 360);
      live(doc, 0, (widgets) => widgets[0].getBounds().forEach((v, k) => expect(v).toBeCloseTo(moved.bounds[k], 2)));
      expect(ink(render(doc, 0, 2), [300, 60, 330, 260], 2)).toBeGreaterThan(50);
      const again = saved(doc);
      checkTree(again);
      expect(formFields(again, 0)).toEqual(formFields(doc, 0));
    });
  }

  for (const rotate of [0, 90] as const) {
    it("measures from the corner of the visible page when it is cropped" + (rotate ? " and turned" : ""), () => {
      const doc = blank(1, LETTER, rotate);
      doc.findPage(0).put("CropBox", [50, 100, 500, 700]);
      const [id] = addFields(doc, 0, [{ type: "text", bounds: [10, 20, 110, 40], props: { name: "t", defaultValue: "x" } }]);
      const rect = items(object(doc, id).get("Rect")).map((v) => v.asNumber());
      // By hand: 10 from the left and 20 from the top of the box [50 100 500 700], turned or not.
      expect(rect).toEqual(rotate ? [70, 110, 90, 210] : [60, 660, 160, 680]);
      const [field] = formFields(doc, 0);
      expect(field.bounds).toEqual([10, 20, 110, 40]);
      live(doc, 0, (widgets) => widgets[0].getBounds().forEach((v, k) => expect(v).toBeCloseTo(field.bounds[k], 2)));
      expect(ink(render(doc, 0, 2), [10, 20, 110, 40], 2)).toBeGreaterThan(50);
      checkTree(saved(doc));
    });
  }
});

describe("many fields", () => {
  it("adds 500 to a page and lists 5,000 quickly", () => {
    const doc = blank(10);
    const grid = (): NewField[] =>
      Array.from({ length: 500 }, (_, i) => ({
        type: i % 5 === 4 ? "checkbox" : i % 5 === 3 ? "combo" : "text",
        bounds: [20 + (i % 10) * 58, 20 + Math.floor(i / 10) * 15, 72 + (i % 10) * 58, 32 + Math.floor(i / 10) * 15],
        props: i % 5 === 3 ? { options: [{ label: "a", value: "a" }] } : {},
      }));
    let start = performance.now();
    const ids = addFields(doc, 0, grid());
    const adding = performance.now() - start;
    expect(ids.length).toBe(500);
    for (let page = 1; page < 10; page++) addFields(doc, page, grid());
    for (let page = 0; page < 10; page += 2) setTabOrder(doc, page, "rows");

    start = performance.now();
    const all = allFields(doc);
    const listing = performance.now() - start;
    expect(all.length).toBe(5000);
    expect(new Set(all.map((f) => f.name)).size).toBe(5000);
    expect(all[4999]).toMatchObject({ page: 9, tabIndex: 499 });

    start = performance.now();
    expect(formFields(doc, 9).length).toBe(500);
    const reading = performance.now() - start;
    console.log("form-edit timings: add 500 fields " + adding.toFixed(0) + " ms, allFields over 5,000 " + listing.toFixed(0) + " ms, formFields of 500 " + reading.toFixed(0) + " ms");
    expect(adding).toBeLessThan(5000);
    expect(listing).toBeLessThan(2000);
    expect(reading).toBeLessThan(2000);
    checkTree(doc);
  }, 120_000);
});
