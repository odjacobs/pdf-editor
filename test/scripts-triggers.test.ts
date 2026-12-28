/// The events that set scripts off, questions, timers, `global` and typing.
/// Each script leaves a mark by setting a field, so that when it ran, how
/// often, and as part of which undo step can all be seen.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createEngine } from "../src/engine/engine";
import { prepareScripts } from "../src/engine/scripts-runtime";
import { NEEDS_ANSWER, type ScriptAnswer, type ScriptEffect, type ScriptQuestion } from "../src/engine/scripts-types";
import type { EngineApi, ScriptRun } from "../src/engine/types";
import { mupdf, validatePdf } from "./helpers";

beforeAll(() => prepareScripts());

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = ReturnType<Doc["newDictionary"]>;

interface Made {
  type?: "Tx" | "Btn" | "Ch";
  flags?: number;
  options?: string[];
  value?: string;
  maxLength?: number;
  /** /AA entries by key. */
  scripts?: Record<string, string>;
}

/** A two-page document with fields down the first page, and a field `mark` for scripts to write to. */
function build(fields: Record<string, Made>, more?: (d: Doc, make: { js: (s: string) => Obj; pages: Obj[]; refs: Record<string, Obj> }) => void): Uint8Array {
  const d = new mupdf.PDFDocument();
  const helvetica = d.addSimpleFont(new mupdf.Font("Helvetica"));
  const pages: Obj[] = [];
  for (let n = 0; n < 2; n++) {
    const page = d.addPage([0, 0, 300, 700], 0, d.newDictionary(), "");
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
  const refs: Record<string, Obj> = {};
  let y = 690;
  for (const [name, made] of Object.entries({ mark: {}, ...fields } as Record<string, Made>)) {
    y -= 28;
    const w = d.newDictionary();
    w.put("Type", d.newName("Annot"));
    w.put("Subtype", d.newName("Widget"));
    const rect = d.newArray();
    for (const n of [20, y, 220, y + 20]) rect.push(n);
    w.put("Rect", rect);
    w.put("P", pages[0]);
    w.put("F", 4);
    const type = made.type ?? "Tx";
    w.put("FT", d.newName(type));
    w.put("T", d.newString(name));
    w.put("DA", d.newString("/Helv 12 Tf 0 g"));
    if (made.flags) w.put("Ff", made.flags);
    if (made.maxLength) w.put("MaxLen", made.maxLength);
    if (made.value !== undefined) w.put("V", d.newString(made.value));
    if (made.options) {
      const opt = d.newArray();
      for (const o of made.options) opt.push(d.newString(o));
      w.put("Opt", opt);
    }
    if (type === "Btn" && !((made.flags ?? 0) & (1 << 16))) {
      // A check box, with its two states.
      const normal = d.newDictionary();
      for (const state of ["Yes", "Off"]) {
        const form = d.newDictionary();
        form.put("Type", d.newName("XObject"));
        form.put("Subtype", d.newName("Form"));
        const box = d.newArray();
        for (const n of [0, 0, 200, 20]) box.push(n);
        form.put("BBox", box);
        normal.put(state, d.addStream("", form));
      }
      const ap = d.newDictionary();
      ap.put("N", normal);
      w.put("AP", ap);
      w.put("AS", d.newName("Off"));
      w.put("V", d.newName("Off"));
    }
    if (made.scripts) {
      const aa = d.newDictionary();
      for (const [key, script] of Object.entries(made.scripts)) aa.put(key, js(script));
      w.put("AA", aa);
    }
    const ref = d.addObject(w);
    refs[name] = ref;
    pages[0].get("Annots").push(ref);
    list.push(ref);
  }
  const form = d.newDictionary();
  form.put("Fields", list);
  const dr = d.newDictionary();
  const fonts = d.newDictionary();
  fonts.put("Helv", helvetica);
  dr.put("Font", fonts);
  form.put("DR", dr);
  d.getTrailer().get("Root").put("AcroForm", d.addObject(form));
  more?.(d, { js, pages, refs });
  return d.saveToBuffer("").asUint8Array().slice();
}

/** Add the value of `what` to the mark field. */
const mark = (what: string) => `getField('mark').value = getField('mark').valueAsString + '${what} ';`;

function open(bytes: Uint8Array): EngineApi {
  const engine = createEngine(mupdf);
  engine.open(bytes);
  return engine;
}

const field = (engine: EngineApi, name: string) => engine.getFields(0).find((f) => f.name === name)!;
const id = (engine: EngineApi, name: string) => field(engine, name).id;
const marked = (engine: EngineApi) => field(engine, "mark").value.trim();
const set = (engine: EngineApi, name: string, value: string) => engine.setFieldValue(0, id(engine, name), value);
const errors = (effects: ScriptEffect[]) => effects.filter((e) => e.kind === "error");
const said = (run: ScriptRun) => run.effects.flatMap((e) => (e.kind === "console" ? [e.text] : []));
const console_ = (engine: EngineApi, code: string) => said(engine.runConsole(code)).at(-1);

/** Run a call as the window does: asking each question it stops at, with the answers given here. */
function asking<T>(engine: EngineApi, answers: ScriptAnswer[], call: () => T): { result: T; asked: ScriptQuestion[] } {
  const given: ScriptAnswer[] = [];
  const asked: ScriptQuestion[] = [];
  for (;;) {
    engine.setScriptAnswers([...given]);
    try {
      return { result: call(), asked };
    } catch (err) {
      const message = (err as Error).message;
      if (!message.startsWith(NEEDS_ANSWER)) throw err;
      asked.push(JSON.parse(message.slice(NEEDS_ANSWER.length)) as ScriptQuestion);
      if (given.length >= answers.length) throw new Error("More was asked than there are answers for: " + message);
      given.push(answers[given.length]);
    }
  }
}

describe("the document's own events", () => {
  const bytes = build({}, (d, { js }) => {
    const aa = d.newDictionary();
    for (const key of ["WC", "WS", "DS", "WP", "DP"]) aa.put(key, js(mark(key) + "console.println(event.type + ' ' + event.name)"));
    d.getTrailer().get("Root").put("AA", aa);
  });

  it("runs each once, as an undo step of its own", () => {
    const engine = open(bytes);
    const names = { WC: "Doc WillClose", WS: "Doc WillSave", DS: "Doc DidSave", WP: "Doc WillPrint", DP: "Doc DidPrint" } as const;
    for (const [trigger, name] of Object.entries(names)) {
      const run = engine.runDocumentScripts(trigger as keyof typeof names);
      expect(said(run)).toEqual([name]);
      expect(run.info?.canUndo).toBe(true);
    }
    expect(marked(engine)).toBe("WC WS DS WP DP");
    engine.undo();
    expect(marked(engine)).toBe("WC WS DS WP");
  });

  it("has a will-save script's change in the saved file", () => {
    const engine = open(bytes);
    engine.runDocumentScripts("WS");
    const saved = engine.save().bytes!;
    validatePdf(saved);
    expect(marked(open(saved))).toBe("WS");
  });

  it("runs none with scripts turned off", () => {
    const engine = open(bytes);
    engine.setScriptSettings({ enabled: false });
    for (const trigger of ["WC", "WS", "DS", "WP", "DP"] as const) expect(engine.runDocumentScripts(trigger)).toEqual({ info: null, effects: [] });
    expect(marked(engine)).toBe("");
  });
});

describe("pages, widgets and clicks", () => {
  const all = { D: mark("D"), U: mark("U"), E: mark("E"), X: mark("X"), Fo: mark("Fo"), Bl: mark("Bl") };

  it("runs a page's close and open scripts, and those of its widgets", () => {
    const engine = open(
      build({ box: { scripts: { PO: mark("PO"), PC: mark("PC"), PV: mark("PV"), PI: mark("PI") } } }, (d, { js, pages }) => {
        const aa = d.newDictionary();
        aa.put("O", js(mark("O")));
        aa.put("C", js(mark("C")));
        pages[0].put("AA", aa);
      }),
    );
    engine.runPageScripts(null, 0);
    expect(marked(engine)).toBe("O PO PV");
    engine.runPageScripts(0, 1);
    expect(marked(engine)).toBe("O PO PV PI PC C");
    engine.undo();
    expect(marked(engine)).toBe("O PO PV");
  });

  it("runs a text field's mouse and focus scripts, each for its own event", () => {
    const engine = open(build({ name: { scripts: all } }));
    expect(engine.scriptFields(0)).toEqual([{ id: id(engine, "name"), triggers: ["U", "D", "E", "X", "Fo", "Bl"] }]);
    for (const trigger of ["E", "D", "Fo", "U", "Bl", "X"] as const) expect(engine.runWidgetScript(0, id(engine, "name"), trigger).info).not.toBeNull();
    expect(marked(engine)).toBe("E D Fo U Bl X");
    // A widget with nothing for an event does nothing, and makes no step.
    expect(engine.runWidgetScript(0, id(engine, "mark"), "U")).toEqual({ info: null, effects: [] });
  });

  it("runs a check box's mouse-up script once, in the step that checks it", () => {
    const engine = open(build({ agree: { type: "Btn", scripts: { U: mark("U:' + event.target.value + '") } } }));
    engine.toggleField(0, id(engine, "agree"));
    expect(marked(engine)).toBe("U:Yes");
    expect(field(engine, "agree").on).toBe(true);
    engine.undo();
    expect(marked(engine)).toBe("");
    expect(field(engine, "agree").on).toBe(false);
  });

  it("offers a read-only check box as a place to click", () => {
    const engine = open(build({ agree: { type: "Btn", flags: 1, scripts: { U: mark("U") } } }));
    const [hit] = engine.scriptClickables(0);
    engine.runClickScript(0, hit.id);
    expect(marked(engine)).toBe("U");
  });

  it("runs a bookmark's script, added after where it goes", () => {
    const engine = open(
      build({}, (d, { pages }) => {
        const outlines = d.addObject(d.newDictionary());
        const item = d.newDictionary();
        item.put("Title", d.newString("Second"));
        item.put("Parent", outlines);
        const dest = d.newArray();
        dest.push(pages[1]);
        dest.push(d.newName("Fit"));
        item.put("Dest", dest);
        const ref = d.addObject(item);
        outlines.put("First", ref);
        outlines.put("Last", ref);
        outlines.put("Count", 1);
        d.getTrailer().get("Root").put("Outlines", outlines);
        const link = d.newDictionary();
        link.put("Type", d.newName("Annot"));
        link.put("Subtype", d.newName("Link"));
        const rect = d.newArray();
        for (const n of [20, 20, 120, 40]) rect.push(n);
        link.put("Rect", rect);
        link.put("Dest", dest);
        pages[0].get("Annots").push(d.addObject(link));
      }),
    );
    const places = engine.scriptPlaces();
    expect(places.bookmarks).toEqual([{ path: [0], label: "Second" }]);
    expect(places.links.map((l) => l.label)).toEqual(["Link 1 on page 1"]);
    engine.setScript({ kind: "bookmark", path: [0] }, mark("bookmark"));
    engine.setScript({ kind: "annot", page: 0, id: places.links[0].id, trigger: "A" }, mark("link"));
    // Both still go where they went.
    expect(engine.outline()[0].page).toBe(1);
    engine.runBookmarkScript([0]);
    const run = engine.runClickScript(0, places.links[0].id);
    expect(run.effects).toEqual([{ kind: "goTo", page: 1 }]);
    expect(marked(engine)).toBe("bookmark link");
    validatePdf(engine.save({ optimize: true }).bytes!);
    engine.setScript({ kind: "bookmark", path: [0] }, null);
    expect(engine.outline()[0].page).toBe(1);
    expect(engine.scriptInventory().map((e) => e.where)).toEqual(["Link on page 1"]);
  });

  it("does not load the document again after a script that changed nothing", () => {
    const engine = open(
      build({ go: { type: "Btn", flags: 1 << 16, scripts: { U: "app.alert('hello')", E: "1" } } }, (d, { js, pages }) => {
        const aa = d.newDictionary();
        aa.put("O", js("app.alert('page')"));
        pages[1].put("AA", aa);
      }),
    );
    const [button] = engine.scriptClickables(0);
    const loads = vi.spyOn(mupdf.Document, "openDocument");
    expect(engine.runClickScript(0, button.id).info).toBeNull();
    expect(engine.runWidgetScript(0, button.id, "E").info).toBeNull();
    expect(engine.runPageScripts(0, 1).info).toBeNull();
    expect(loads).not.toHaveBeenCalled();
    // One that changes something makes a step, and undoing it does load afresh: the spy sees loading.
    engine.runConsole("getField('mark').value = 'x'");
    engine.undo();
    expect(loads).toHaveBeenCalled();
    loads.mockRestore();
  });
});

describe("typing", () => {
  const type = (engine: EngineApi, name: string, value: string, change: string, selStart = value.length, selEnd = selStart) =>
    engine.fieldKeystroke(0, id(engine, name), { value, change, selStart, selEnd });

  it("puts each change through a custom script, which may rewrite or refuse it", () => {
    const engine = open(
      build({
        upper: { scripts: { K: "if (!event.willCommit) event.change = event.change.toUpperCase();" } },
        letters: { scripts: { K: "if (!event.willCommit && /[0-9]/.test(event.change)) event.rc = false;" } },
        merged: { scripts: { K: "if (!event.willCommit) console.println(AFMergeChange(event) + ' ' + event.value + ' ' + event.selStart + '-' + event.selEnd)" } },
      }),
    );
    expect(engine.scriptFields(0).map((f) => f.triggers)).toEqual([["K"], ["K"], ["K"]]);
    expect(type(engine, "upper", "AB", "cd")).toMatchObject({ rc: true, change: "CD", selStart: 2, selEnd: 2, info: null });
    expect(type(engine, "letters", "a", "1").rc).toBe(false);
    expect(type(engine, "letters", "a", "b").rc).toBe(true);
    expect(said(type(engine, "merged", "hello", "EY", 1, 3))).toEqual(["hEYlo hello 1-3"]);
  });

  it("judges Acrobat's own keystroke scripts itself, without running them", () => {
    const engine = open(
      build({
        amount: { scripts: { K: 'AFNumber_Keystroke(2, 0, 0, 0, "", true);' } },
        comma: { scripts: { K: 'AFNumber_Keystroke(2, 2, 0, 0, "", true);' } },
        share: { scripts: { K: "AFPercent_Keystroke(1, 0);" } },
        day: { scripts: { K: 'AFDate_KeystrokeEx("dd/mm/yyyy");' } },
        time: { scripts: { K: "AFTime_Keystroke(1);" } },
        zip: { scripts: { K: "AFSpecial_Keystroke(0);" } },
        phone: { scripts: { K: "AFSpecial_Keystroke(2);" } },
        ssn: { scripts: { K: "AFSpecial_Keystroke(3);" } },
        short: { maxLength: 3, scripts: { K: 'AFNumber_Keystroke(0, 1, 0, 0, "", true);' } },
      }),
    );
    const allowed = (name: string, typed: string) => [...typed].every((c, i) => type(engine, name, typed.slice(0, i), c).rc);
    for (const [name, good, bad] of [
      ["amount", ["-12.50", "+.5", "0"], ["1,5", "1.2.3", "a", "1-"]],
      ["comma", ["-12,50", "3.5"], ["1,2,3", "x"]],
      ["share", ["12.5"], ["12%"]],
      ["day", ["31/12/2026", "31 Dec 2026"], []],
      ["time", ["9:30 pm", "1430", "23:59:59"], ["9h", "123:4"]],
      ["zip", ["12345"], ["123456", "12a"]],
      ["phone", ["(555) 123-4567", "555-1234", "555.123.4567"], ["phone", "55512345678"]],
      ["ssn", ["123-45-6789", "123456789"], ["123-45-678901"]],
    ] as [string, string[], string[]][]) {
      for (const text of good) expect([name, text, allowed(name, text)]).toEqual([name, text, true]);
      for (const text of bad) expect([name, text, allowed(name, text)]).toEqual([name, text, false]);
    }
    expect(type(engine, "short", "12", "345").change).toBe("3");
  });

  it("lets a custom script call Acrobat's keystroke functions", () => {
    const engine = open(build({ amount: { scripts: { K: 'AFNumber_Keystroke(2, 0, 0, 0, "", true); if (event.rc) console.println("ok")' } } }));
    expect(type(engine, "amount", "1", "x").rc).toBe(false);
    expect(said(type(engine, "amount", "1", "2"))).toEqual(["ok"]);
  });

  it("changes nothing with scripts turned off", () => {
    const engine = open(build({ upper: { scripts: { K: "event.rc = false" } } }));
    engine.setScriptSettings({ enabled: false });
    expect(type(engine, "upper", "", "a")).toMatchObject({ rc: true, change: "a" });
    expect(engine.scriptFields(0)).toEqual([]);
  });

  it("knows a combo box that takes text of one's own", () => {
    const engine = open(build({ pick: { type: "Ch", flags: (1 << 17) | (1 << 18), options: ["a", "b"] }, fixed: { type: "Ch", flags: 1 << 17, options: ["a"] } }));
    expect([field(engine, "pick").editable, field(engine, "fixed").editable]).toEqual([true, undefined]);
    set(engine, "pick", "something else");
    expect(field(engine, "pick").value).toBe("something else");
  });
});

describe("questions", () => {
  const ASKS =
    "var go = app.alert('Carry on?', 1, 2, 'First'); var who = app.response('Your name?', 'Second', 'Bo'); " +
    "getField('mark').value = go + ' ' + who; app.alert('Done'); console.println('end')";
  const bytes = build({ go: { type: "Btn", flags: 1 << 16, scripts: { U: ASKS } } });

  it("stops at each, changing nothing, and runs again with the answers so far", () => {
    const engine = open(bytes);
    const [button] = engine.scriptClickables(0);
    const { result, asked } = asking(engine, [4, "Ada"], () => engine.runClickScript(0, button.id));
    expect(asked).toEqual([
      { kind: "alert", message: "Carry on?", title: "First", type: 2 },
      { kind: "response", message: "Your name?", title: "Second", initial: "Bo" },
    ]);
    expect(marked(engine)).toBe("4 Ada");
    // What the thrown-away runs showed is not shown; the answered questions are not shown again.
    expect(result.effects).toEqual([{ kind: "alert", message: "Done", title: "" }, { kind: "console", text: "end" }]);
    // One step, whatever was asked on the way.
    engine.undo();
    expect(marked(engine)).toBe("");
    expect(engine.redo().canRedo).toBe(false);
  });

  it("hands a cancelled question on as Acrobat does", () => {
    const engine = open(bytes);
    const [button] = engine.scriptClickables(0);
    asking(engine, [3, null], () => engine.runClickScript(0, button.id));
    expect(marked(engine)).toBe("3 null");
  });

  it("leaves the document as it was until the last answer", () => {
    const engine = open(bytes);
    const [button] = engine.scriptClickables(0);
    engine.setScriptAnswers([4]);
    expect(() => engine.runClickScript(0, button.id)).toThrow(NEEDS_ANSWER);
    expect(marked(engine)).toBe("");
    expect(engine.takeScriptEffects()).toEqual([]);
  });

  it("asks from within the edit that fills a field in, before refusing anything", () => {
    const engine = open(build({ age: { scripts: { V: "event.rc = app.alert('Really ' + event.value + '?', 2, 2) === 4" } } }));
    asking(engine, [4], () => set(engine, "age", "7"));
    expect(field(engine, "age").value).toBe("7");
    expect(() => asking(engine, [3], () => set(engine, "age", "9"))).toThrow(/does not accept/);
    expect(field(engine, "age").value).toBe("7");
  });

  it("takes the defaults when not asked to stop, and gives up asking a script that will not stop", () => {
    const engine = open(build({}));
    expect(console_(engine, "app.alert('?', 1, 2) + app.response('?', 't', 'x')")).toBe("4x");
    const { result, asked } = asking(engine, Array.from({ length: 30 }, () => 3), () => engine.runConsole("var n = 0; while (n < 25) { app.alert('again', 1, 2); n++; } n"));
    expect(asked).toHaveLength(20);
    expect(errors(result.effects)).toHaveLength(1);
    expect(said(result).at(-1)).toBe("25");
  });
});

describe("timers", () => {
  const timer = (run: ScriptRun) => run.effects.filter((e) => e.kind === "timer" || e.kind === "clearTimer");

  it("hands the window a wait, and runs the code when it says", () => {
    const engine = open(build({}));
    const set_ = engine.runConsole(`global.once = app.setTimeOut("${mark("once").replaceAll('"', '\\"')}", 500)`);
    expect(timer(set_)).toEqual([{ kind: "timer", id: 1, delay: 500, repeat: false }]);
    expect(marked(engine)).toBe("");
    expect(engine.runTimer(1).info).not.toBeNull();
    expect(marked(engine)).toBe("once");
    // It has run out.
    expect(engine.runTimer(1)).toEqual({ info: null, effects: [] });
  });

  it("repeats an interval until it is cleared, no faster than ten times a second", () => {
    const engine = open(build({}));
    expect(timer(engine.runConsole(`global.t = app.setInterval("console.println('tick')", 1)`))).toEqual([{ kind: "timer", id: 1, delay: 100, repeat: true }]);
    expect(said(engine.runTimer(1))).toEqual(["tick"]);
    expect(said(engine.runTimer(1))).toEqual(["tick"]);
    expect(timer(engine.runConsole("app.clearInterval(global.t)"))).toEqual([{ kind: "clearTimer", id: 1 }]);
    expect(engine.runTimer(1)).toEqual({ info: null, effects: [] });
  });

  it("caps how many may wait", () => {
    const engine = open(build({}));
    const run = engine.runConsole("for (var i = 0; i < 100; i++) app.setTimeOut('1', 100)");
    expect(timer(run)).toHaveLength(16);
    expect(errors(run.effects)).toHaveLength(1);
  });

  it("drops them when scripts are turned off, and when another document opens", () => {
    const bytes = build({});
    const engine = open(bytes);
    engine.runConsole("app.setInterval('1', 100)");
    engine.setScriptSettings({ enabled: false });
    engine.setScriptSettings({ enabled: true });
    expect(engine.runTimer(1)).toEqual({ info: null, effects: [] });
    engine.runConsole("app.setInterval('console.println(1)', 100)");
    engine.open(bytes);
    expect(engine.runTimer(2)).toEqual({ info: null, effects: [] });
  });
});

describe("global", () => {
  const bytes = build({ go: { type: "Btn", flags: 1 << 16, scripts: { U: "global.n = (global.n || 0) + 1; console.println(global.n + ' ' + global.from)" } } }, (d, { js }) => {
    const names = d.newDictionary();
    const node = d.newDictionary();
    const pairs = d.newArray();
    pairs.push(d.newString("start"));
    pairs.push(d.addObject(js("if (global.from === undefined) global.from = 'start';")));
    node.put("Names", pairs);
    names.put("JavaScript", node);
    d.getTrailer().get("Root").put("Names", names);
  });

  it("is kept from run to run, and gone when the document is opened again", () => {
    const engine = open(bytes);
    const [button] = engine.scriptClickables(0);
    const click = () => said(engine.runClickScript(0, button.id))[0];
    expect([click(), click(), click()]).toEqual(["1 start", "2 start", "3 start"]);
    console_(engine, "global.from = 'console'; global.when = new Date(2026, 0, 2); global.list = [1, { a: 2 }]");
    expect(click()).toBe("4 console");
    expect(console_(engine, "[global.when.getFullYear(), global.list[1].a, delete global.from, global.from]")).toBe('[2026,2,true,null]');
    engine.open(bytes);
    expect(said(engine.runClickScript(0, engine.scriptClickables(0)[0].id))).toEqual(["1 start"]);
  });

  it("is not changed by a run that stopped to ask", () => {
    const engine = open(build({}));
    asking(engine, [4], () => engine.runConsole("global.n = (global.n || 0) + 1; app.alert('?', 1, 2)"));
    expect(console_(engine, "global.n")).toBe("1");
  });

  it("accepts setPersistent and says it is ignored", () => {
    const engine = open(build({}));
    expect(said(engine.runConsole("global.x = 1; global.setPersistent('x', true); 'ok'"))).toEqual([expect.stringMatching(/ignored/), "ok"]);
  });
});
