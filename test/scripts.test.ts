import { beforeAll, describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { INVALID_VALUE } from "../src/engine/form-types";
import { decodeScript } from "../src/engine/scripts-doc";
import { prepareScripts } from "../src/engine/scripts-runtime";
import type { ScriptEffect } from "../src/engine/scripts-types";
import type { EngineApi } from "../src/engine/types";
import { mupdf, validatePdf } from "./helpers";

beforeAll(() => prepareScripts());

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = ReturnType<Doc["newDictionary"]>;

interface FieldMade {
  scripts?: Record<string, string>;
  value?: string;
  type?: "Tx" | "Btn" | "Ch";
  flags?: number;
  options?: string[];
  /** The script of the widget's own action. */
  click?: string;
}

/** A two-page document with fields down the first page. */
function build(fields: Record<string, FieldMade>, more?: (d: Doc, make: { js: (s: string) => Obj; pages: Obj[] }) => void): Uint8Array {
  const d = new mupdf.PDFDocument();
  const pages: Obj[] = [];
  for (const words of ["Alpha beta, gamma.", "Second page"]) {
    const resources = d.newDictionary();
    const fonts = d.newDictionary();
    fonts.put("F1", d.addSimpleFont(new mupdf.Font("Helvetica")));
    resources.put("Font", fonts);
    const page = d.addPage([0, 0, 300, 400], 0, resources, `BT /F1 12 Tf 20 20 Td (${words}) Tj ET`);
    d.insertPage(-1, page);
    page.put("Annots", d.newArray());
    pages.push(page);
  }
  const js = (script: string) => {
    const action = d.newDictionary();
    action.put("S", d.newName("JavaScript"));
    action.put("JS", d.newString(script));
    return action;
  };
  const list = d.newArray();
  const co = d.newArray();
  let y = 390;
  for (const [name, made] of Object.entries(fields)) {
    y -= 28;
    const w = d.newDictionary();
    w.put("Type", d.newName("Annot"));
    w.put("Subtype", d.newName("Widget"));
    const rect = d.newArray();
    for (const n of [20, y, 220, y + 20]) rect.push(n);
    w.put("Rect", rect);
    w.put("P", pages[0]);
    w.put("F", 4);
    w.put("FT", d.newName(made.type ?? "Tx"));
    w.put("T", d.newString(name));
    w.put("DA", d.newString("/Helv 12 Tf 0 g"));
    if (made.flags) w.put("Ff", made.flags);
    if (made.value !== undefined) w.put("V", d.newString(made.value));
    if (made.options) {
      const opt = d.newArray();
      for (const o of made.options) opt.push(d.newString(o));
      w.put("Opt", opt);
    }
    if (made.click) w.put("A", js(made.click));
    if (made.scripts) {
      const aa = d.newDictionary();
      for (const [key, script] of Object.entries(made.scripts)) aa.put(key, js(script));
      w.put("AA", aa);
    }
    const ref = d.addObject(w);
    pages[0].get("Annots").push(ref);
    list.push(ref);
    if (made.scripts?.C) co.push(ref);
  }
  const form = d.newDictionary();
  form.put("Fields", list);
  form.put("DA", d.newString("/Helv 0 Tf 0 g"));
  const dr = d.newDictionary();
  const fonts = d.newDictionary();
  fonts.put("Helv", d.addSimpleFont(new mupdf.Font("Helvetica")));
  dr.put("Font", fonts);
  form.put("DR", dr);
  if (co.length) form.put("CO", co);
  d.getTrailer().get("Root").put("AcroForm", d.addObject(form));
  more?.(d, { js, pages });
  return d.saveToBuffer("").asUint8Array().slice();
}

function open(bytes: Uint8Array): EngineApi {
  const engine = createEngine(mupdf);
  engine.open(bytes);
  return engine;
}

const field = (engine: EngineApi, name: string) => engine.getFields(0).find((f) => f.name === name)!;
const set = (engine: EngineApi, name: string, value: string) => engine.setFieldValue(0, field(engine, name).id, value);
/** What a field's appearance shows. */
function shown(bytes: Uint8Array, name: string): string {
  const d = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;
  const page = d.loadPage(0) as InstanceType<typeof mupdf.PDFPage>;
  const widget = page.getWidgets().find((w) => w.getName() === name)!;
  const stext = widget.getObject().get("AP", "N");
  const out = stext.readStream().asString();
  return (out.match(/\((?:\\.|[^\\)])*\)\s*Tj|<[0-9a-f]+>\s*Tj/gi) ?? []).map((s) => s.replace(/\s*Tj$/, "").slice(1, -1)).join("");
}
const save = (engine: EngineApi) => engine.save({ optimize: true }).bytes!;
const console_ = (engine: EngineApi, code: string) => {
  const { effects } = engine.runConsole(code);
  const last = effects[effects.length - 1];
  if (last?.kind !== "console") throw new Error(JSON.stringify(effects));
  return last.text;
};
const errors = (effects: ScriptEffect[]) => effects.filter((e) => e.kind === "error");

// ---------------------------------------------------------------------------
// The inventory, and editing it
// ---------------------------------------------------------------------------

/** A document with a script in every place there is. */
function everywhere(): Uint8Array {
  return build(
    {
      amount: { scripts: { K: "k()", F: "f()", V: "v()", C: "c()", U: "up()", E: "enter()", Fo: "focus()" } },
      go: { type: "Btn", flags: 1 << 16, click: "app.alert('clicked')" },
    },
    (d, { js, pages }) => {
      const root = d.getTrailer().get("Root");
      // A name tree of two levels, one script a stream in UTF-16.
      const utf16 = new Uint8Array([0xfe, 0xff, ...[..."// ü €"].flatMap((c) => [c.charCodeAt(0) >> 8, c.charCodeAt(0) & 255])]);
      const streamed = d.newDictionary();
      streamed.put("S", d.newName("JavaScript"));
      streamed.put("JS", d.addStream(utf16, d.newDictionary()));
      const leaf = (name: string, action: Obj) => {
        const node = d.newDictionary();
        const names = d.newArray();
        names.push(d.newString(name));
        names.push(d.addObject(action));
        node.put("Names", names);
        return d.addObject(node);
      };
      const kids = d.newArray();
      kids.push(leaf("alpha", js("var a = 1;")));
      kids.push(leaf("beta", streamed));
      const tree = d.newDictionary();
      tree.put("Kids", kids);
      const names = d.newDictionary();
      names.put("JavaScript", d.addObject(tree));
      root.put("Names", names);

      // The open action goes to a page and then runs.
      const go = d.newDictionary();
      go.put("S", d.newName("GoTo"));
      const dest = d.newArray();
      dest.push(pages[1]);
      dest.push(d.newName("Fit"));
      go.put("D", dest);
      go.put("Next", js("opened()"));
      root.put("OpenAction", go);
      const aa = d.newDictionary();
      for (const key of ["WC", "WS", "DS", "WP", "DP"]) aa.put(key, js(key + "()"));
      root.put("AA", aa);
      const pageAa = d.newDictionary();
      pageAa.put("O", js("pageOpen()"));
      pageAa.put("C", js("pageClose()"));
      pages[1].put("AA", pageAa);

      const item = d.newDictionary();
      item.put("Title", d.newString("Run me"));
      item.put("A", js("bookmark()"));
      const outlines = d.addObject(d.newDictionary());
      item.put("Parent", outlines);
      const ref = d.addObject(item);
      outlines.put("First", ref);
      outlines.put("Last", ref);
      outlines.put("Count", 1);
      root.put("Outlines", outlines);

      const link = d.newDictionary();
      link.put("Type", d.newName("Annot"));
      link.put("Subtype", d.newName("Link"));
      const rect = d.newArray();
      for (const n of [20, 20, 120, 40]) rect.push(n);
      link.put("Rect", rect);
      link.put("A", js("this.pageNum = 1; app.alert('link')"));
      pages[0].get("Annots").push(d.addObject(link));
    },
  );
}

describe("the inventory", () => {
  it("lists every place a script is, with its text", () => {
    const engine = open(everywhere());
    const list = engine.scriptInventory().map((e) => `${e.where}: ${e.name} = ${e.script}`);
    expect(list).toEqual([
      "Document: alpha = var a = 1;",
      "Document: beta = // ü €",
      "Document: When opened = opened()",
      "Document: Before close = WC()",
      "Document: Before save = WS()",
      "Document: After save = DS()",
      "Document: Before print = WP()",
      "Document: After print = DP()",
      "Page 2: Page opened = pageOpen()",
      "Page 2: Page closed = pageClose()",
      "Field amount: Keystroke = k()",
      "Field amount: Format = f()",
      "Field amount: Validate = v()",
      "Field amount: Calculate = c()",
      "Field amount: Mouse up = up()",
      "Field amount: Mouse enter = enter()",
      "Field amount: Focus = focus()",
      "Field go: Click = app.alert('clicked')",
      "Bookmark Run me: Click = bookmark()",
      "Link on page 1: Click = this.pageNum = 1; app.alert('link')",
    ]);
    expect(engine.scriptStatus()).toMatchObject({ count: 20, enabled: true, ready: true });
  });

  it("changes each as one undo step, and the file stays sound", () => {
    const engine = open(everywhere());
    const before = engine.scriptInventory();
    for (const [n, { target }] of before.entries()) engine.setScript(target, `changed(${n})`);
    expect(engine.scriptInventory().map((e) => e.script)).toEqual(before.map((_, n) => `changed(${n})`));
    const bytes = save(engine);
    validatePdf(bytes);
    expect(open(bytes).scriptInventory().map((e) => e.script)).toEqual(before.map((_, n) => `changed(${n})`));
    for (let n = before.length - 1; n >= 0; n--) engine.undo();
    expect(engine.scriptInventory()).toEqual(before);
  });

  it("adds, renames and removes document-level scripts and actions", () => {
    const engine = open(build({ total: {} }));
    expect(engine.scriptInventory()).toEqual([]);
    engine.addDocumentScript("helpers", "function twice(x) { return 2 * x; } // € ü 中");
    expect(() => engine.addDocumentScript("helpers", "")).toThrow(/already/);
    engine.setScript({ kind: "open" }, "opened()");
    engine.setScript({ kind: "docAction", trigger: "WP" }, "printing()");
    engine.setScript({ kind: "pageAction", page: 1, trigger: "O" }, "turned()");
    engine.setScript({ kind: "field", name: "total", trigger: "C" }, "event.value = 1");
    const long = "// " + "é".repeat(5000);
    engine.setScript({ kind: "document", name: "long" }, long);
    engine.renameDocumentScript("helpers", "Helpers");
    let bytes = save(engine);
    validatePdf(bytes);
    const again = open(bytes);
    expect(again.scriptInventory().map((e) => [e.name, e.script])).toEqual([
      ["Helpers", "function twice(x) { return 2 * x; } // € ü 中"],
      ["long", long],
      ["When opened", "opened()"],
      ["Before print", "printing()"],
      ["Page opened", "turned()"],
      ["Calculate", "event.value = 1"],
    ]);
    // A field given a calculation joins the calculation order, and leaves it again.
    expect(again.calculationOrder()).toEqual(["total"]);
    again.setScript({ kind: "field", name: "total", trigger: "C" }, null);
    expect(again.calculationOrder()).toEqual([]);
    for (const target of again.scriptInventory().map((e) => e.target)) again.setScript(target, null);
    expect(again.scriptInventory()).toEqual([]);
    bytes = save(again);
    validatePdf(bytes);
    expect(Buffer.from(bytes).includes("JavaScript")).toBe(false);
  });

  it("removes all scripts in one step, keeping what else an action did", () => {
    const engine = open(everywhere());
    const count = engine.scriptInventory().length;
    engine.removeAllScripts();
    expect(engine.scriptInventory()).toEqual([]);
    const bytes = save(engine);
    validatePdf(bytes);
    expect(Buffer.from(bytes).includes("JavaScript")).toBe(false);
    const d = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;
    expect(d.getTrailer().get("Root", "OpenAction", "S").asName()).toBe("GoTo");
    engine.undo();
    expect(engine.scriptInventory()).toHaveLength(count);
  });

  it("reads strings and streams in the PDF's encodings", () => {
    expect(decodeScript(new Uint8Array([0x41, 0xa0, 0x84, 0xfc]))).toBe("A€—ü");
    expect(decodeScript(new Uint8Array([0xef, 0xbb, 0xbf, 0xc3, 0xbc]))).toBe("ü");
  });
});

// ---------------------------------------------------------------------------
// A field's own scripts
// ---------------------------------------------------------------------------

const DISCOUNTED = `
var sum = AFMakeNumber(this.getField("a").value) + AFMakeNumber(getField("b").value);
if (sum > 100) sum = sum * 0.9;
event.value = sum;
`;

describe("field scripts", () => {
  const sums = () => build({ a: {}, b: {}, total: { scripts: { C: DISCOUNTED } } });

  it("works out a custom calculation when a value is set, as one undo step", () => {
    const engine = open(sums());
    set(engine, "a", "80");
    set(engine, "b", "40");
    expect(field(engine, "total").value).toBe("108");
    expect(shown(save(engine), "total")).toBe("108");
    validatePdf(save(engine));
    engine.undo();
    expect([field(engine, "b").value, field(engine, "total").value]).toEqual(["", "80"]);
    expect(engine.takeScriptEffects()).toEqual([]);
  });

  it("leaves custom scripts alone when scripts are turned off", () => {
    const engine = open(sums());
    engine.setScriptSettings({ enabled: false });
    set(engine, "a", "80");
    expect(field(engine, "total").value).toBe("");
    expect(engine.runOpenScripts()).toEqual({ info: null, effects: [] });
    expect(() => engine.runConsole("1")).toThrow(/turned off/);
  });

  it("calculates from a calculated field, and calls document functions", () => {
    const engine = open(
      build(
        { a: {}, double: { scripts: { C: "event.value = twice(getField('a').value)" } }, more: { scripts: { C: "event.value = getField('double').value + 1" } } },
        (d, { js }) => {
          const names = d.newDictionary();
          const node = d.newDictionary();
          const pairs = d.newArray();
          pairs.push(d.newString("lib"));
          pairs.push(d.addObject(js("function twice(x) { return x * 2; } app.alert('from the library')")));
          node.put("Names", pairs);
          names.put("JavaScript", node);
          d.getTrailer().get("Root").put("Names", names);
        },
      ),
    );
    set(engine, "a", "21");
    expect(field(engine, "more").value).toBe("43");
    // Reading the library in again for its functions shows nothing.
    expect(engine.takeScriptEffects()).toEqual([]);
  });

  it("lets a validation refuse a value, saying what the script said", () => {
    const engine = open(
      build({
        age: { scripts: { V: "if (event.value < 18) { app.alert('Adults only'); event.rc = false; } else getField('note').value = 'ok ' + event.value;" } },
        note: {},
      }),
    );
    expect(() => set(engine, "age", "12")).toThrow(INVALID_VALUE + "Adults only");
    expect(field(engine, "age").value).toBe("");
    expect(engine.takeScriptEffects()).toEqual([]);
    set(engine, "age", "30");
    // What the script set elsewhere is part of the same step, and drawn.
    expect(field(engine, "note").value).toBe("ok 30");
    expect(shown(save(engine), "note")).toBe("ok 30");
    engine.undo();
    expect(field(engine, "note").value).toBe("");
    expect(engine.getFields(0).map((f) => f.value)).toEqual(["", ""]);
  });

  it("takes the value a keystroke script gives back, and runs it on choices too", () => {
    const engine = open(
      build({
        code: { scripts: { K: "if (event.willCommit) event.value = event.value.toUpperCase();" } },
        size: { type: "Ch", flags: 1 << 17, options: ["S", "M"], scripts: { V: "event.rc = event.value == 'M';" } },
      }),
    );
    set(engine, "code", "abc");
    expect(field(engine, "code").value).toBe("ABC");
    expect(() => set(engine, "size", "S")).toThrow(INVALID_VALUE);
    set(engine, "size", "M");
    expect(field(engine, "size").value).toBe("M");
  });

  it("draws what a custom format script shows while the value stays as typed", () => {
    const engine = open(build({ price: { scripts: { F: "event.value = 'CHF ' + util.printf('%,0.2f', Number(event.value));" } } }));
    set(engine, "price", "1234.5");
    expect(field(engine, "price").value).toBe("1234.5");
    const bytes = save(engine);
    validatePdf(bytes);
    expect(shown(bytes, "price")).toBe("CHF 1,234.50");
  });

  it("formats with the AF functions a custom script calls", () => {
    const engine = open(build({ money: { scripts: { F: 'if (event.value != "") AFNumber_Format(2, 0, 0, 0, "$", true);' } }, due: { scripts: { F: 'AFDate_FormatEx("d mmm yyyy"); // ours' } } }));
    set(engine, "money", "1234.5");
    set(engine, "due", "2026-12-23");
    const bytes = save(engine);
    expect([shown(bytes, "money"), shown(bytes, "due")]).toEqual(["$1,234.50", "23 Dec 2026"]);
  });

  it("runs a button's click, a link's and a page's scripts", () => {
    const engine = open(everywhere());
    const [button, link] = engine.scriptClickables(0);
    expect([button.label, link.label]).toEqual(["Button go", "Link that runs a script"]);
    expect(link.bounds).toEqual([20, 360, 120, 380]);
    expect(engine.runClickScript(0, button.id).effects).toEqual([{ kind: "alert", message: "clicked", title: "" }]);
    const run = engine.runClickScript(0, link.id);
    expect(run.info).toBeNull();
    expect(run.effects).toEqual([{ kind: "goTo", page: 1 }, { kind: "alert", message: "link", title: "" }]);
    engine.setScript({ kind: "pageAction", page: 1, trigger: "O" }, "getField('amount').value = 7");
    engine.setScript({ kind: "field", name: "amount", trigger: "C" }, null);
    engine.setScript({ kind: "field", name: "amount", trigger: "F" }, null);
    const turned = engine.runPageScripts(0, 1);
    expect(errors(turned.effects)).toEqual([]);
    expect(turned.info?.canUndo).toBe(true);
    expect(field(engine, "amount").value).toBe("7");
    expect(engine.runPageScripts(null, 0)).toEqual({ info: null, effects: [] });
  });

  it("runs the document scripts and open action once when a document is opened", () => {
    const engine = open(
      build({ stamp: {} }, (d, { js }) => {
        d.getTrailer().get("Root").put("OpenAction", js("getField('stamp').value = greeting; app.alert({cMsg: 'Welcome', cTitle: 'Hi'})"));
        const names = d.newDictionary();
        const node = d.newDictionary();
        const pairs = d.newArray();
        pairs.push(d.newString("lib"));
        pairs.push(d.addObject(js("var greeting = 'hello'; console.println('loaded')")));
        node.put("Names", pairs);
        names.put("JavaScript", node);
        d.getTrailer().get("Root").put("Names", names);
      }),
    );
    const run = engine.runOpenScripts();
    expect(run.effects).toEqual([{ kind: "console", text: "loaded" }, { kind: "alert", message: "Welcome", title: "Hi" }]);
    expect(run.info?.canUndo).toBe(true);
    expect(field(engine, "stamp").value).toBe("hello");
    expect(engine.runOpenScripts()).toEqual({ info: null, effects: [] });
  });
});

// ---------------------------------------------------------------------------
// The API
// ---------------------------------------------------------------------------

describe("the sandbox's API", () => {
  const engine = () => open(build({ "who.first": { value: "Ada" }, "who.last": { value: "007" }, box: { type: "Btn" }, pick: { type: "Ch", options: ["a", "b"] } }));
  let shared: EngineApi;
  beforeAll(async () => {
    await prepareScripts();
    shared = engine();
  });
  const run = (code: string) => console_(shared, code);

  it("knows the page on show", () => {
    const e = engine();
    e.setScriptSettings({ enabled: true, fileName: "form.pdf", page: 1 });
    expect(console_(e, "[pageNum, documentFileName]")).toBe('[1,"form.pdf"]');
  });

  it("answers about the document and its fields", () => {
    expect(run("[numPages, numFields, getNthFieldName(1), this.getPageNumWords(0), this.getPageNthWord(0, 1)]")).toBe('[2,4,"who.last",3,"beta"]');
    expect(run("getField('who.last').value + 1")).toBe("8");
    expect(run("getField('who.last').valueAsString")).toBe("007");
    expect(run("getField('who').getArray().map(function (f) { return f.name })")).toBe('["who.first","who.last"]');
    expect(run("getField('nothing')")).toBe("null");
    expect(run("[getField('pick').numItems, getField('pick').getItemAt(1), getField('box').type, getPageBox('Crop', 0)]")).toBe('[2,"b","checkbox",[0,400,300,0]]');
  });

  it("changes a field's looks and state", () => {
    const e = engine();
    e.runConsole("var f = getField('who.first'); f.readonly = true; f.required = true; f.display = display.noPrint; f.textColor = color.red; f.fillColor = color.ltGray; f.borderColor = color.blue; f.textSize = 9;");
    expect(console_(e, "var f = getField('who.first'); [f.readonly, f.required, f.display, f.hidden, f.textColor, f.fillColor, f.borderColor, f.textSize]")).toBe(
      '[true,true,2,false,["RGB",1,0,0],["G",0.75],["RGB",0,0,1],9]',
    );
    e.runConsole("getField('box').checkThisBox(0, true)");
    expect(console_(e, "getField('box').isBoxChecked(0)")).toBe("false");
    e.runConsole("resetForm(['who.first'])");
    expect(console_(e, "getField('who.first').value")).toBe("");
    validatePdf(save(e));
  });

  it("has util.printf, printd, scand and printx as Acrobat documents them", () => {
    expect(run("util.printf('%.2f %d %s %x', 1.005, 3.9, 'a', 255)")).toBe("1.01 3 a ff");
    expect(run("util.printf('%,0.2f|%,2.2f|%,4.1f|%+d|%05d|%-4s|', 1234567.891, 1234.5, -9999, 5, 42, 'ab')")).toBe("1,234,567.89|1.234,50|-9'999.0|+5|00042|ab  |");
    expect(run("var d = new Date(2026, 11, 23, 14, 5, 9); util.printd('yyyy-mm-dd HH:MM:ss', d)")).toBe("2026-12-23 14:05:09");
    expect(run("util.printd('dddd, mmmm d, yyyy h:MM tt', new Date(2026, 11, 23, 14, 5))")).toBe("Wednesday, December 23, 2026 2:05 pm");
    expect(run("util.printd('dd/mm/yy', util.scand('mm/dd/yyyy', '12/23/2026'))")).toBe("23/12/26");
    expect(run("util.scand('yyyy-mm-dd', 'no date')")).toBe("null");
    expect(run("util.printx('(999) 999-9999', 'aaa 4155551234')")).toBe("(415) 555-1234");
    expect(run("util.printx('>AAA-<XX', 'abcDE')")).toBe("ABC-de");
  });

  it("has AF functions that do what the native ones do", () => {
    const format = (call: string, value: string) => run(`event.value = ${JSON.stringify(value)}; ${call}; event.value`);
    expect(format('AFNumber_Format(2, 0, 0, 0, "$", true)', "1234.5")).toBe("$1,234.50");
    expect(format('AFNumber_Format(0, 1, 2, 0, "", true)', "-12.5")).toBe("(13)");
    expect(format("AFPercent_Format(1, 0)", "0.256")).toBe("25.6%");
    expect(format("AFSpecial_Format(2)", "5551234567")).toBe("(555) 123-4567");
    expect(format("AFSpecial_Format(3)", "123456789")).toBe("123-45-6789");
    expect(format("AFTime_Format(1)", "14:30")).toBe("2:30 pm");
    expect(format('AFDate_FormatEx("mm/dd/yy")', "23 Dec 2026")).toBe("12/23/26");
    expect(format('AFSimple_Calculate("SUM", new Array("who"))', "")).toBe("7");
    expect(run("AFMakeNumber('12,5') + AFMakeNumber('') + AFMakeNumber(3)")).toBe("15.5");
    expect(run("AFMergeChange({value: 'abc', change: 'X', selStart: 1, selEnd: 2, willCommit: false})")).toBe("aXc");
    expect(run("event.value = '200'; event.rc = true; AFRange_Validate(true, 0, true, 100); event.rc")).toBe("false");
    expect(run("event.value = 'x'; event.willCommit = true; event.rc = true; AFNumber_Keystroke(2, 0, 0, 0, '', true); event.rc")).toBe("false");
  });

  it("answers alerts and questions with the default, and goes on", () => {
    const { effects } = shared.runConsole("[app.alert('?', 1, 2), app.response('Name?', 't', 'Bo'), app.viewerType, typeof app.platform]");
    expect(effects.map((e) => e.kind)).toEqual(["alert", "console", "console"]);
    expect(effects[effects.length - 1]).toEqual({ kind: "console", text: '[4,"Bo","Exchange-Pro","string"]' });
    expect(shared.runConsole("app.setTimeOut('console.println(\"later\")', 5); console.println('now')").effects.map((e) => (e.kind === "console" ? e.text : e.kind))).toEqual(["now", "undefined", "timer"]);
  });

  it("does nothing that would reach outside, and says what was refused", () => {
    const { effects, info } = shared.runConsole(
      "this.submitForm('https://example.com'); this.mailDoc(); this.importDataObject('x'); this.saveAs('/c/x.pdf'); this.exportAsFDF(); app.launchURL('https://example.com'); SOAP.request({}); Net.HTTP.request({}); ADBC.newConnection('x'); 0",
    );
    expect(info).toBeNull();
    expect(effects.filter((e) => e.kind === "refused").map((e) => (e.kind === "refused" ? e.name : ""))).toEqual([
      "Doc.submitForm", "Doc.mailDoc", "Doc.importDataObject", "Doc.saveAs", "Doc.exportAsFDF", "app.launchURL", "SOAP.request", "Net.HTTP.request", "ADBC.newConnection",
    ]);
  });

  it("has nothing of the host in it", () => {
    expect(run("[typeof fetch, typeof process, typeof require, typeof window, typeof self, typeof XMLHttpRequest, typeof Buffer, typeof setTimeout, typeof host]")).toBe(
      JSON.stringify(Array(9).fill("undefined")),
    );
    // The function constructor inside the sandbox is the sandbox's own.
    expect(run("(function () {}).constructor('return typeof process')()")).toBe("undefined");
  });

  it("stops an endless loop, and runs the next script", () => {
    const e = engine();
    e.setScriptSettings({ enabled: true, timeLimit: 100 });
    const from = Date.now();
    expect(errors(e.runConsole("while (true) {}").effects)).toEqual([{ kind: "error", where: "Console", message: "The script ran too long. The program stopped it." }]);
    expect(errors(e.runConsole("try { for (;;) {} } catch (x) {} 'went on'").effects)).toHaveLength(1);
    expect(Date.now() - from).toBeLessThan(5000);
    expect(console_(e, "1 + 1")).toBe("2");
  });

  it("stops a script that takes too much memory or stack", async () => {
    const e = engine();
    expect(errors(e.runConsole("'x'.repeat(1e9)").effects)[0]).toMatchObject({ message: "The script used too much memory. The program stopped it." });
    expect(errors(e.runConsole("function f() { return f() } f()").effects)[0]).toMatchObject({ kind: "error" });
    expect(console_(e, "1 + 1")).toBe("2");
    // Overflowing the stack from inside a built-in upsets the whole module: the spare takes over.
    expect(errors(e.runConsole("var o = {}; for (var i = 0; i < 1e6; i++) o = {o: o}; JSON.stringify(o)").effects)).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(console_(e, "1 + 2")).toBe("3");
  });

  it("does not let an endless calculation hold up filling in", () => {
    const e = open(build({ a: {}, t: { scripts: { C: "while (true) {}" } } }));
    e.setScriptSettings({ enabled: true, timeLimit: 100 });
    set(e, "a", "1");
    expect(field(e, "a").value).toBe("1");
    expect(errors(e.takeScriptEffects())).toEqual([{ kind: "error", where: "Field t: Calculate", message: "The script ran too long. The program stopped it." }]);
  });
});

describe("a protected document", () => {
  it("has its scripts run without their changing what may not be changed", () => {
    const plain = open(build({ a: {} }, (d, { js }) => d.getTrailer().get("Root").put("OpenAction", js("getField('a').value = 'x'; app.alert('ran')"))));
    plain.setSecurity({ openPassword: "", permissionsPassword: "owner", permissions: { print: "high", changes: "none", copy: false, accessibility: true }, method: "aes-256" } as never);
    const bytes = save(plain);
    const engine = open(bytes);
    const run = engine.runOpenScripts();
    expect(run.info).toBeNull();
    expect(run.effects).toEqual([{ kind: "refused", name: "a change to a protected document" }, { kind: "alert", message: "ran", title: "" }]);
    expect(() => engine.scriptInventory()).toThrow(/has protection/);
    expect(() => engine.addDocumentScript("x", "1")).toThrow(/has protection/);
  });
});

