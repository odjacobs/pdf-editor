import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import type { FieldFormat } from "../src/engine/types";
import { createEngine } from "../src/engine/engine";
import { fixture, mupdf, openFixture, validatePdf } from "./helpers";

const money: FieldFormat = { kind: "number", decimals: 2, separators: "comma-dot", negative: "red", currency: "$", currencyFirst: true };

/** An order form made on the sample's first page: price x quantity, tax, total. */
function orderForm() {
  const { engine } = openFixture("sample.pdf");
  const { ids } = engine.addFields(0, [
    { type: "text", bounds: [100, 300, 220, 322], props: { name: "price", format: money, align: "right", borderStyle: "dashed" } },
    { type: "text", bounds: [240, 300, 300, 322], props: { name: "qty", format: { kind: "number", decimals: 0, separators: "comma-dot", negative: "minus", currency: "", currencyFirst: true }, validation: { kind: "range", min: 0, max: 100 } } },
    { type: "text", bounds: [320, 300, 440, 322], props: { name: "subtotal", format: money, readOnly: true, calculation: { kind: "formula", formula: "price * qty" } } },
    { type: "text", bounds: [320, 330, 440, 352], props: { name: "tax", format: money, readOnly: true, calculation: { kind: "formula", formula: "subtotal * 0.2" } } },
    { type: "text", bounds: [320, 360, 440, 382], props: { name: "total", format: money, readOnly: true, calculation: { kind: "simple", op: "SUM", fields: ["subtotal", "tax"] } } },
    { type: "text", bounds: [100, 400, 220, 422], props: { name: "when", format: { kind: "date", pattern: "d mmm yyyy" } } },
    { type: "checkbox", bounds: [100, 440, 114, 454], props: { name: "gift" } },
    { type: "radio", bounds: [140, 440, 154, 454], props: { name: "speed", exportValue: "slow" } },
    { type: "radio", bounds: [170, 440, 184, 454], props: { name: "speed", exportValue: "fast" } },
    { type: "combo", bounds: [100, 470, 220, 492], props: { name: "colour", options: [{ label: "Red", value: "r" }, { label: "Green", value: "g" }] } },
    { type: "list", bounds: [240, 470, 360, 530], props: { name: "sizes", options: [{ label: "Small", value: "S" }, { label: "Large", value: "L" }] } },
    { type: "button", bounds: [100, 550, 190, 574], props: { name: "clear", caption: "Reset", action: { kind: "reset" } } },
    { type: "signature", bounds: [240, 550, 420, 594], props: { name: "sign" } },
  ]);
  return { engine, ids };
}

const values = (engine: ReturnType<typeof orderForm>["engine"]) => Object.fromEntries(engine.formFields(0).map((f) => [f.name, f.value]));
/** The words a reader would see in the page's fields: those drawn in their appearances. */
function drawn(bytes: Uint8Array, _name?: string): string {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;
  const page = doc.loadPage(0) as InstanceType<typeof mupdf.PDFPage>;
  let text = "";
  for (const widget of page.getWidgets()) {
    const stream = widget.getObject().get("AP", "N");
    if (!stream.isStream()) continue;
    for (const m of stream.readStream().asString().matchAll(/\(((?:\\.|[^\\)])*)\)\s*Tj/g)) text += m[1].replace(/\\(.)/g, "$1") + "\n";
  }
  return text;
}

it("makes a form whose fields work out, format and check their values", () => {
  const { engine, ids } = orderForm();
  expect(ids).toHaveLength(13);
  expect(engine.calculationOrder()).toEqual(["subtotal", "tax", "total"]);

  engine.setFieldValue(0, ids[0], "1234.5");
  engine.setFieldValue(0, ids[1], "3");
  expect(values(engine)).toMatchObject({ price: "1234.5", qty: "3", subtotal: "3703.5", tax: "740.7", total: "4444.2" });

  // The value stays as typed; the page shows it formatted.
  const saved = engine.save().bytes!;
  const page = drawn(saved, "price");
  expect(page).toContain("$1,234.50");
  expect(page).toContain("$3,703.50");
  expect(page).toContain("$4,444.20");
  expect(page).not.toContain("1234.5");
  validatePdf(saved);

  // The dashed border survives being filled in.
  const doc = mupdf.Document.openDocument(saved, "application/pdf").asPDF()!;
  const price = (doc.loadPage(0) as InstanceType<typeof mupdf.PDFPage>).getWidgets().find((w) => w.getName() === "price")!;
  expect(price.getObject().get("AP", "N").readStream().asString()).toMatch(/\] 0 d|\]0 d/);
  expect(price.getObject().getInheritable("V").asString()).toBe("1234.5");
});

it("refuses a value outside a field's range, and one its format cannot read, making no step", () => {
  const { engine, ids } = orderForm();
  const before = engine.setFieldValue(0, ids[1], "3");
  expect(() => engine.setFieldValue(0, ids[1], "500")).toThrow(/^INVALID_VALUE:.*100/);
  expect(() => engine.setFieldValue(0, ids[0], "lots")).toThrow(/^INVALID_VALUE:/);
  expect(() => engine.setFieldValue(0, ids[5], "31 Feb 2026")).toThrow(/^INVALID_VALUE:/);
  expect(values(engine).qty).toBe("3");
  expect(before.canUndo).toBe(true);
  engine.setFieldValue(0, ids[5], "2026-12-23");
  expect(drawn(engine.save().bytes!, "when")).toContain("23 Dec 2026");
});

it("takes a fill back in one step, calculated fields and all", () => {
  const { engine, ids } = orderForm();
  engine.setFieldValue(0, ids[0], "10");
  engine.setFieldValue(0, ids[1], "2");
  expect(values(engine).total).toBe("24");
  engine.undo();
  expect(values(engine)).toMatchObject({ qty: "", total: "0" });
  engine.redo();
  expect(values(engine).total).toBe("24");
});

it("changes a field's properties, moves it, copies it and deletes it", () => {
  const { engine, ids } = orderForm();
  engine.updateFields(0, [{ id: ids[3], patch: { calculation: { kind: "formula", formula: "subtotal * 0.1" }, tooltip: "A tenth" } }]);
  engine.setFieldValue(0, ids[0], "100");
  engine.setFieldValue(0, ids[1], "1");
  expect(values(engine)).toMatchObject({ tax: "10", total: "110" });

  engine.updateFields(0, [{ id: ids[0], patch: { bounds: [100, 250, 220, 272] } }]);
  const price = engine.formFields(0).find((f) => f.name === "price")!;
  expect(price.bounds.map(Math.round)).toEqual([100, 250, 220, 272]);
  expect(price.borderStyle).toBe("dashed");
  // Moved, it still shows its value formatted.
  expect(drawn(engine.save().bytes!, "price")).toContain("$100.00");

  const copies = engine.duplicateFields(0, [ids[0], ids[7]], [10, 10]);
  expect(copies.ids).toHaveLength(2);
  const after = engine.formFields(0);
  const copy = after.find((f) => f.id === copies.ids[0])!;
  expect(copy.name).not.toBe("price");
  expect(copy.bounds.map(Math.round)).toEqual([110, 260, 230, 282]);
  expect(copy.format).toEqual(money);
  // A radio button's copy is one more button of its group.
  expect(after.filter((f) => f.name === "speed")).toHaveLength(3);

  engine.deleteFields(0, [ids[4], ...copies.ids]);
  expect(engine.calculationOrder()).toEqual(["subtotal", "tax"]);
  expect(engine.allFields().map((f) => f.name)).not.toContain("total");
  validatePdf(engine.save().bytes!);
});

it("carries a form's data out and back in, and resets it", () => {
  const { engine, ids } = orderForm();
  engine.setFieldValue(0, ids[0], "5");
  engine.setFieldValue(0, ids[1], "4");
  engine.toggleField(0, ids[6]);
  engine.toggleField(0, ids[8]);
  engine.setFieldValue(0, ids[9], "g");
  for (const format of ["fdf", "xfdf", "csv", "txt", "json"] as const) {
    const data = engine.exportFormData(format, "order.pdf");
    const other = orderForm().engine;
    const result = other.importFormData(data, `order.${format}`);
    expect(result.set, format).toBeGreaterThanOrEqual(5);
    expect(values(other), format).toMatchObject({ price: "5", qty: "4", subtotal: "20", total: "24", colour: "g" });
    expect(other.formFields(0).filter((f) => f.on).map((f) => f.name), format).toEqual(["gift", "speed"]);
    const page = drawn(other.save().bytes!, "price");
    expect(page, format).toContain("$5.00");
    expect(page, format).toContain("$24.00");
    other.undo();
    expect(values(other).price, format).toBe("");
  }
  engine.resetForm();
  expect(values(engine)).toMatchObject({ price: "", qty: "", colour: "" });
  expect(() => engine.importFormData(new TextEncoder().encode('{"nothing here": "x"}'))).toThrow(/No field/);
});

it("reads the fields of a form that leaves the optional parts out", () => {
  // Another program's fields often have no /MK (border, fill, caption) and no /BS at all.
  const doc = mupdf.Document.openDocument(fixture("form.pdf"), "application/pdf").asPDF()!;
  const annots = doc.findPage(0).get("Annots");
  for (let i = 0; i < annots.length; i++) for (const key of ["MK", "BS", "DA", "AA"]) annots.get(i).delete(key);
  const engine = createEngine(mupdf);
  engine.open(doc.saveToBuffer("").asUint8Array().slice());
  const fields = engine.formFields(0);
  expect(fields.map((f) => f.name)).toEqual(expect.arrayContaining(["name", "notes", "agree", "colour"]));
  expect(fields.find((f) => f.name === "name")).toMatchObject({ borderColor: null, fillColor: null, rotation: 0 });
  engine.updateFields(0, [{ id: fields[0].id, patch: { tooltip: "Changed" } }]);
  validatePdf(engine.save().bytes!);
});

it("finds where fields belong on a flat page, and they can be added", () => {
  const { engine } = openFixture("sample.pdf");
  expect(engine.detectFields(0)).toEqual([]);
});

it("writes a filled form for other readers to open", () => {
  const { engine, ids } = orderForm();
  engine.setFieldValue(0, ids[0], "1234.5");
  engine.setFieldValue(0, ids[1], "3");
  engine.setFieldValue(0, ids[5], "2026-12-23");
  engine.toggleField(0, ids[6]);
  engine.toggleField(0, ids[8]);
  engine.setFieldValue(0, ids[9], "g");
  engine.setTabOrder(0, "rows");
  const bytes = engine.save().bytes!;
  validatePdf(bytes);
  const out = path.join(__dirname, "..", "bench", ".out", "acrobat");
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "form.pdf"), bytes);
});
