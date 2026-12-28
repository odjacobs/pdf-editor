/// One run of scripts against the open document: the sandbox, and this side of
/// the calls the sandbox's API makes (see scripts-prelude.ts). A session lives
/// for one edit or one call of the engine. It changes the document's
/// dictionaries as the scripts ask, and draws what changed afterwards; what a
/// script wants shown is collected as effects, since a script cannot stop to
/// wait for anyone.
import type * as MuPDF from "mupdf";
import * as formData from "./form-data";
import * as formEdit from "./form-edit";
import * as formRun from "./form-run";
import { checkValue, evaluate, formatValue, keystrokeAllowed, makeNumber, readMoment, readScripts } from "./form-script";
import { INVALID_VALUE, type FieldFormat, type FieldValidation } from "./form-types";
import { chainScripts, documentScripts } from "./scripts-doc";
import type { CustomScripts } from "./scripts-hooks";
import { PRELUDE } from "./scripts-prelude";
import { newSandbox, scriptsReady, type Sandbox } from "./scripts-runtime";
import { NEEDS_ANSWER, type KeyChange, type ScriptAnswer, type ScriptEffect, type ScriptQuestion } from "./scripts-types";
import { formFields } from "./xfdf";

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;
type Field = ReturnType<typeof formFields>[number];

/** What a session takes from the engine, and leaves with it. */
export interface Host {
  effects: ScriptEffect[];
  fileName: string;
  /** The page being looked at, counted from 0. */
  page: number;
  /** How long one script may run, in milliseconds. */
  timeLimit: number;
  /** Refuse (throw) unless the document lets its reader copy from it. */
  checkCopy(): void;
  /** The answers to the questions of the run about to be made, in order; null when a script is not to ask. */
  answers: ScriptAnswer[] | null;
  /** What `global` held after the last run, as JSON. Kept while the document is open. */
  globals?: string;
  /** The timers scripts have set and that have not run out. */
  timers: Map<number, Timer>;
  lastTimer: number;
}

export interface Timer {
  code: string;
  delay: number;
  repeat: boolean;
}

/** The most timers a document's scripts may have waiting, and the shortest wait one may ask for, in milliseconds. */
const MAX_TIMERS = 16;
const MIN_DELAY = 100;
/** The most questions one run may ask: past it they are answered with their default. */
const MAX_QUESTIONS = 20;

/** All the scripts of one session together may take this many times the limit for one. */
const BUDGET = 10;
const MAX_EFFECTS = 200;
const MAX_TEXT = 10_000;
const MAX_VALUE = 1_000_000;

export interface ScriptEvent {
  name: string;
  type: string;
  value?: string;
  willCommit?: boolean;
  /** The names of the field the event is for, and of the one whose change set it off. */
  target?: string;
  source?: string;
  /** For a keystroke. */
  change?: string;
  selStart?: number;
  selEnd?: number;
}

export interface EventResult {
  rc: boolean;
  value: string;
  red: boolean;
  change: string;
  selStart: number;
  selEnd: number;
}

const str = (o: Obj): string | undefined => (o.isString() ? o.asString() : o.isName() ? o.asName() : undefined);
const items = (o: Obj): Obj[] => (o.isArray() ? Array.from({ length: o.length }, (_, i) => o.get(i)) : []);
const num = (o: Obj, otherwise = 0) => (o.isNumber() ? o.asNumber() : otherwise);
const numberOf = (o: Obj) => (o.isIndirect() ? o.asIndirect() : 0);

const READ_ONLY = 1;
const REQUIRED = 1 << 1;
const MULTILINE = 1 << 12;
const PASSWORD = 1 << 13;
const PUSHBUTTON = 1 << 16;
const RADIO = 1 << 15;
const COMBO = 1 << 17;
const HIDDEN = 1 << 1;
const PRINT = 1 << 2;
const NO_VIEW = 1 << 5;

const typeName = (f: Field): string =>
  f.type === "Tx" ? "text"
  : f.type === "Sig" ? "signature"
  : f.type === "Ch" ? (f.flags & COMBO ? "combobox" : "listbox")
  : f.flags & PUSHBUTTON ? "button"
  : f.flags & RADIO ? "radiobutton"
  : "checkbox";

const isToggle = (f: Field) => f.type === "Btn" && !(f.flags & PUSHBUTTON);

/** The states other than Off a button widget can be drawn in. */
function onStates(widget: Obj): string[] {
  const normal = widget.get("AP", "N");
  const out: string[] = [];
  if (normal.isDictionary() && !normal.isStream()) normal.forEach((_v, k) => String(k) !== "Off" && out.push(String(k)));
  return out;
}

/** A field's choices as [label, value] pairs. */
const choices = (f: Field): [string, string][] =>
  items(f.node.getInheritable("Opt")).map((o) => (o.isArray() ? [str(o.get(1)) ?? "", str(o.get(0)) ?? ""] : [str(o) ?? "", str(o) ?? ""]));

/** A field's value: text, or several for a list with several chosen; Off or the export value for a check box. */
function valueOf(f: Field): string | string[] {
  const v = f.node.getInheritable("V");
  if (v.isArray()) return items(v).map((x) => str(x) ?? "");
  if (v.isStream()) {
    const buffer = v.readStream();
    const text = buffer.asString();
    buffer.destroy();
    return text;
  }
  const value = str(v) ?? (isToggle(f) ? "Off" : "");
  if (isToggle(f) && /^\d+$/.test(value)) return choices(f)[Number(value)]?.[1] ?? value;
  return value;
}

/** A PDF colour array as Acrobat's scripts see one. */
function colour(array: Obj): (string | number)[] {
  const n = items(array).map((o) => num(o));
  return n.length === 1 ? ["G", ...n] : n.length === 3 ? ["RGB", ...n] : n.length === 4 ? ["CMYK", ...n] : ["T"];
}

function components(value: unknown): number[] {
  if (!Array.isArray(value)) throw new Error("The value is not a color.");
  const count = { T: 0, G: 1, RGB: 3, CMYK: 4 }[String(value[0]) as "T"];
  if (count === undefined || value.length <= count) throw new Error("The value is not a color.");
  return value.slice(1, count + 1).map((n) => Math.max(0, Math.min(1, Number(n) || 0)));
}

/** The colour and size of a default appearance string. */
function appearance(da: string): { font: string; size: number; colour: (string | number)[] } {
  const font = /\/(\S+)\s+([\d.]+)\s+Tf/.exec(da);
  const set = /((?:[\d.]+\s+){1,4})(g|rg|k)(?!\S)/.exec(da);
  return {
    font: font?.[1] ?? "Helv",
    size: Number(font?.[2] ?? 0),
    colour: set ? [{ g: "G", rg: "RGB", k: "CMYK" }[set[2] as "g"], ...set[1].trim().split(/\s+/).map(Number)] : ["G", 0],
  };
}

const daOf = (font: string, size: number, c: number[]) =>
  `/${font} ${size} Tf ${c.join(" ")} ${c.length === 1 ? "g" : c.length === 3 ? "rg" : c.length === 4 ? "k" : ""}`.trim();

export class Session implements CustomScripts {
  private sandbox: Sandbox | null = null;
  private spent = 0;
  /** While set, scripts change nothing and show nothing: document-level scripts read in again for their functions, and format scripts. */
  private muted = false;
  private list?: Field[];
  private pageIndex?: Map<number, number>;
  private dirtyValues = new Set<string>();
  private dirtyLooks = new Set<Obj>();
  private calculating = true;
  private calculateAsked = false;
  private valuesWritten = false;
  private refusedProtected = false;
  private reported = new Set<string>();
  /** The field whose change calculations are following. */
  private source?: string;
  /** Set once a script has changed anything in the document. */
  changed = false;
  /**
   * The question the run stopped at, which the caller is to ask before running
   * everything again with the answer. The rerun starts from the beginning with
   * the earlier answers played back in order, so a script whose behaviour does
   * not repeat (Math.random, a date across a second) may ask other things the
   * second time, and be given answers meant for the first.
   */
  question: ScriptQuestion | null = null;
  private asked = 0;
  private newTimers = new Map<number, Timer>();
  private clearedTimers = new Set<number>();

  constructor(
    private host: Host,
    readonly doc: Doc,
    private writable = true,
  ) {}

  dispose() {
    this.sandbox?.dispose();
    this.sandbox = null;
  }

  // ---- Effects -------------------------------------------------------------

  private effect(effect: ScriptEffect) {
    if (this.muted && effect.kind !== "error") return;
    if (this.host.effects.length < MAX_EFFECTS) this.host.effects.push(effect);
  }

  private error(where: string, message: string) {
    // The same script failing again and again (a calculation, say) is told once.
    const key = where + "\n" + message;
    if (this.reported.has(key)) return;
    this.reported.add(key);
    this.effect({ kind: "error", where, message: message.slice(0, MAX_TEXT) });
  }

  // ---- Running ---------------------------------------------------------------

  private get limit() {
    return this.host.timeLimit;
  }

  /** The sandbox, made when first needed, with the document-level scripts read into it. */
  private box(announce = false): Sandbox {
    if (this.sandbox && !this.sandbox.broken) return this.sandbox;
    const box = (this.sandbox = newSandbox(PRELUDE, (op, args) => {
      const result = this.call(op, JSON.parse(args) as unknown[]);
      return result === undefined ? undefined : JSON.stringify(result);
    }));
    const before = this.muted;
    this.muted = !announce;
    const restore = () => this.host.globals !== undefined && box.call("restore", this.host.globals);
    try {
      // Kept values are there for the document-level scripts to read, and stand over what those set them to again.
      restore();
      for (const { name, action } of documentScripts(this.doc)) {
        for (const script of chainScripts(action)) this.run(script, `Document script ${name}`, { name: "Open", type: "Doc" });
      }
      restore();
    } finally {
      this.muted = before;
    }
    return box;
  }

  /** Run the document-level scripts as the document opening does: with what they show and change taken up. */
  open() {
    this.box(true);
  }

  private timed(box: Sandbox, code: string, where: string) {
    const left = this.limit * BUDGET - this.spent;
    if (left <= 0) return { ok: false as const, error: "The scripts used too much time. The program did not run the other scripts." };
    const from = Date.now();
    const outcome = box.run(code, where, Math.min(this.limit, left));
    this.spent += Date.now() - from;
    return outcome;
  }

  /** Run a script as the event says. Null when it failed; the failure is among the effects. */
  run(script: string, where: string, event: ScriptEvent): EventResult | null {
    // A run that is to be thrown away has no more to do.
    if (this.question) return null;
    const box = this.sandbox && !this.sandbox.broken ? this.sandbox : this.box();
    box.call("begin", JSON.stringify(event));
    const outcome = this.timed(box, script, where);
    const ended = box.call("end");
    if (!outcome.ok) this.error(where, outcome.error);
    if (!outcome.ok) return null;
    const result = ended ? (JSON.parse(ended) as Partial<EventResult>) : {};
    return {
      rc: result.rc !== false,
      value: String(result.value ?? "").slice(0, MAX_VALUE),
      red: !!result.red,
      change: String(result.change ?? "").slice(0, MAX_VALUE),
      selStart: Number(result.selStart),
      selEnd: Number(result.selEnd),
    };
  }

  /** A field's keystroke script, for a change part-way typed. */
  keystroke(script: string, name: string, key: KeyChange): EventResult | null {
    this.source = name;
    return this.run(script, `Field ${name}: Keystroke`, { name: "Keystroke", type: "Field", willCommit: false, target: name, ...key });
  }

  /** Run typed-in code, giving its value as text among the effects. */
  console(code: string) {
    const box = this.box();
    box.call("begin", JSON.stringify({ name: "Exec", type: "Console" } satisfies ScriptEvent));
    const outcome = this.timed(box, code, "Console");
    box.call("end");
    if (outcome.ok) this.effect({ kind: "console", text: outcome.value.slice(0, MAX_TEXT) });
    else this.error("Console", outcome.error);
  }

  /** Stop here, with the question to ask, when the run came to one it had no answer for. */
  throwIfAsking() {
    if (this.question) throw new Error(NEEDS_ANSWER + JSON.stringify(this.question));
  }

  /** The run stands: keep what `global` holds, and set and clear the timers it asked for. */
  keep() {
    if (this.sandbox && !this.sandbox.broken) {
      const held = this.sandbox.call("snapshot");
      if (held && held.length <= MAX_VALUE) this.host.globals = held;
    }
    for (const id of this.clearedTimers) {
      if (this.host.timers.delete(id)) this.host.effects.push({ kind: "clearTimer", id });
    }
    for (const [id, timer] of this.newTimers) {
      this.host.timers.set(id, timer);
      this.host.effects.push({ kind: "timer", id, delay: timer.delay, repeat: timer.repeat });
    }
    this.newTimers.clear();
    this.clearedTimers.clear();
  }

  /** The recorded answer to a question, or null to take the default: none may be asked, or the run now stops to ask it. */
  private ask(question: ScriptQuestion): { answer: ScriptAnswer } | "default" | "stop" {
    const answers = this.host.answers;
    if (this.muted || !answers) return "default";
    if (this.question) return "stop";
    if (this.asked >= MAX_QUESTIONS) {
      this.error("Questions", "A script asked too many questions. The program used the default answers for the other questions.");
      return "default";
    }
    if (this.asked < answers.length) return { answer: answers[this.asked++] };
    this.question = question;
    this.sandbox?.stop();
    return "stop";
  }

  /** After the last script of a run: the calculations that follow from what was written. */
  finish() {
    if ((this.valuesWritten && this.calculating) || this.calculateAsked) {
      this.valuesWritten = this.calculateAsked = false;
      const { recalculated } = formRun.afterChange(this.doc, []);
      for (const name of recalculated) this.dirtyValues.add(name);
      if (recalculated.length) this.changed = true;
    }
  }

  /** Draw the fields that scripts changed. */
  flush() {
    const looks = [...this.dirtyLooks];
    const values = [...this.dirtyValues];
    this.dirtyLooks.clear();
    this.dirtyValues.clear();
    const byPage = new Map<number, number[]>();
    for (const widget of looks) {
      const page = this.pageOf(widget);
      if (page !== undefined) byPage.set(page, [...(byPage.get(page) ?? []), numberOf(widget)]);
    }
    for (const [page, ids] of byPage) formEdit.redrawFields(this.doc, page, ids);
    if (values.length) formEdit.redrawValues(this.doc, values);
  }

  // ---- The hooks for a field's own scripts ------------------------------------

  private own(name: string) {
    return formRun.fieldScripts(this.doc, name);
  }

  commit(_doc: Doc, name: string, value: string): string {
    this.source = name;
    if (!scriptsReady()) return value;
    const scripts = this.own(name);
    const custom = (keystroke: string) => readScripts({ keystroke }).format.kind === "custom";
    const steps: [string, string | undefined][] = [
      ["Keystroke", scripts.keystroke?.trim() && custom(scripts.keystroke) ? scripts.keystroke : undefined],
      ["Validate", readScripts(scripts).validation.kind === "custom" ? scripts.validate : undefined],
    ];
    for (const [event, script] of steps) {
      if (!script) continue;
      const mark = this.host.effects.length;
      const result = this.run(script, `Field ${name}: ${event}`, { name: event, type: "Field", value, willCommit: true, target: name });
      // A script that fails refuses nothing, as in Acrobat.
      if (!result) continue;
      if (!result.rc) {
        const said = this.host.effects.slice(mark).flatMap((e) => (e.kind === "alert" ? [e.message] : []));
        this.host.effects = this.host.effects.filter((e, i) => i < mark || e.kind !== "alert");
        throw new Error(INVALID_VALUE + (said.join(" ") || "The field's script does not accept this value."));
      }
      value = result.value;
    }
    return value;
  }

  calculate(_doc: Doc, name: string, value: string): { value: string | null; wrote: boolean } {
    const none = { value: null, wrote: false };
    if (!scriptsReady() || !this.calculating) return none;
    const script = this.own(name).calculate;
    if (!script) return none;
    const before = this.valuesWritten;
    this.valuesWritten = false;
    const result = this.run(script, `Field ${name}: Calculate`, { name: "Calculate", type: "Field", value, target: name, source: this.source });
    const wrote = this.valuesWritten;
    this.valuesWritten = before;
    return { value: result?.rc ? result.value : null, wrote };
  }

  format(_doc: Doc, name: string, value: string): { text: string; red: boolean } | null {
    if (!scriptsReady()) return null;
    const script = this.own(name).format;
    if (!script?.trim()) return null;
    // Made first: making it reads the document-level scripts in, which has a muting of its own.
    this.box();
    const before = this.muted;
    this.muted = true;
    try {
      const result = this.run(script, `Field ${name}: Format`, { name: "Format", type: "Field", value, willCommit: true, target: name });
      return result && { text: result.value, red: result.red };
    } finally {
      this.muted = before;
    }
  }

  // ---- The document, for the sandbox -------------------------------------------

  private fields(): Field[] {
    return (this.list ??= formFields(this.doc));
  }

  /** The field of a name, or all those below it when it names a group. */
  private named(name: string): Field[] {
    const exact = this.fields().filter((f) => f.name === name);
    return exact.length ? exact : this.fields().filter((f) => f.name.startsWith(name + "."));
  }

  private pageOf(widget: Obj): number | undefined {
    if (!this.pageIndex) {
      this.pageIndex = new Map();
      for (let i = 0; i < this.doc.countPages(); i++) for (const a of items(this.doc.findPage(i).get("Annots"))) this.pageIndex.set(numberOf(a), i);
    }
    return this.pageIndex.get(numberOf(widget));
  }

  private checkPage(page: unknown): number {
    const n = Number(page);
    if (!Number.isInteger(n) || n < 0 || n >= this.doc.countPages()) throw new Error("There is no such page.");
    return n;
  }

  /** Whether a change may be made now; noted when the document's protection says no. */
  private mayWrite(): boolean {
    if (this.muted) return false;
    if (!this.writable && !this.refusedProtected) {
      this.refusedProtected = true;
      this.effect({ kind: "refused", name: "a change to a protected document" });
    }
    return this.writable;
  }

  private setValue(field: Field, value: string | string[]) {
    if (field.type === "Sig" || (field.type === "Btn" && field.flags & PUSHBUTTON)) return;
    const values = (Array.isArray(value) ? value : [value]).map((v) => String(v).slice(0, MAX_VALUE));
    if (JSON.stringify([valueOf(field)].flat()) === JSON.stringify(values)) return;
    if (!this.mayWrite()) return;
    const d = this.doc;
    if (isToggle(field)) {
      const wanted = values[0] ?? "Off";
      const at = choices(field).findIndex(([, v]) => v === wanted);
      const state = wanted === "Off" || wanted === "" ? "Off" : at >= 0 ? (onStates(field.widgets[at] ?? field.node)[0] ?? wanted) : wanted;
      if (state !== "Off" && !field.widgets.some((w) => onStates(w).includes(state))) return;
      field.node.put("V", d.newName(state));
      for (const widget of field.widgets) widget.put("AS", d.newName(onStates(widget).includes(state) ? state : "Off"));
    } else {
      if (field.type === "Ch") {
        const all = choices(field);
        const indices = values.map((v) => all.findIndex(([, x]) => x === v)).filter((i) => i >= 0).sort((a, b) => a - b);
        field.node.delete("I");
        if (indices.length) field.node.put("I", this.array(indices.map((i) => d.newInteger(i))));
      }
      field.node.put("V", values.length > 1 ? this.array(values.map((v) => d.newString(v))) : d.newString(values[0] ?? ""));
      field.node.delete("RV");
      this.dirtyValues.add(field.name);
    }
    this.changed = this.valuesWritten = true;
  }

  private array(values: (Obj | number)[]): Obj {
    const out = this.doc.newArray();
    for (const v of values) out.push(v);
    return out;
  }

  private get(field: Field, prop: string): unknown {
    const widget = field.widgets[0];
    const flags = num(widget.get("F"));
    const da = () => appearance(str(widget.getInheritable("DA")) ?? str(this.doc.getTrailer().get("Root", "AcroForm", "DA")) ?? "");
    switch (prop) {
      case "value":
        return field.type === "Btn" && field.flags & PUSHBUTTON ? null : valueOf(field);
      case "valueAsString":
        return [valueOf(field)].flat().join(",");
      case "defaultValue": {
        const dv = field.node.getInheritable("DV");
        return str(dv) ?? "";
      }
      case "readonly":
        return !!(field.flags & READ_ONLY);
      case "required":
        return !!(field.flags & REQUIRED);
      case "multiline":
        return !!(field.flags & MULTILINE);
      case "password":
        return !!(field.flags & PASSWORD);
      case "charLimit":
        return num(field.node.getInheritable("MaxLen"));
      case "hidden":
        return !!(flags & HIDDEN);
      case "display":
        return flags & HIDDEN ? 1 : flags & NO_VIEW ? 3 : flags & PRINT ? 0 : 2;
      case "textColor":
        return da().colour;
      case "textSize":
        return da().size;
      case "fillColor":
        return colour(widget.get("MK", "BG"));
      case "borderColor":
      case "strokeColor":
        return colour(widget.get("MK", "BC"));
      case "rect": {
        const r = items(widget.get("Rect")).map((o) => num(o));
        return [Math.min(r[0], r[2]), Math.max(r[1], r[3]), Math.max(r[0], r[2]), Math.min(r[1], r[3])];
      }
      case "page": {
        const pages = field.widgets.map((w) => this.pageOf(w) ?? -1);
        return pages.length === 1 ? pages[0] : pages;
      }
      case "numItems":
        return choices(field).length;
      case "items":
        return choices(field);
      case "currentValueIndices": {
        const at = [valueOf(field)].flat().map((v) => choices(field).findIndex(([, x]) => x === v)).filter((i) => i >= 0);
        return at.length > 1 ? at : (at[0] ?? -1);
      }
      case "exportValues":
        return choices(field).length ? choices(field).map(([, v]) => v) : field.widgets.flatMap(onStates);
      case "caption":
        return str(widget.get("MK", "CA")) ?? "";
      default:
        return null;
    }
  }

  private set(field: Field, prop: string, value: unknown) {
    const d = this.doc;
    if (prop === "value") return this.setValue(field, value as string | string[]);
    if (prop === "currentValueIndices") {
      const all = choices(field);
      return this.setValue(field, [value].flat().map((i) => all[Number(i)]?.[1] ?? ""));
    }
    if (!this.mayWrite()) return;
    const redraw = () => field.widgets.forEach((w) => this.dirtyLooks.add(w));
    const flag = (bit: number, on: unknown) => {
      const flags = (field.flags & ~bit) | (on ? bit : 0);
      if (flags === field.flags) return;
      field.node.put("Ff", d.newInteger(flags));
      field.flags = flags;
      this.changed = true;
    };
    const widgetFlags = (make: (f: number) => number) => {
      for (const widget of field.widgets) {
        const now = num(widget.get("F"));
        if (make(now) === now) continue;
        widget.put("F", d.newInteger(make(now)));
        this.changed = true;
      }
    };
    const look = () => {
      redraw();
      this.changed = true;
    };
    switch (prop) {
      case "defaultValue":
        field.node.put("DV", d.newString(String(value)));
        this.changed = true;
        break;
      case "readonly":
        flag(READ_ONLY, value);
        break;
      case "required":
        flag(REQUIRED, value);
        break;
      case "hidden":
        widgetFlags((f) => (value ? f | HIDDEN : f & ~(HIDDEN | NO_VIEW)));
        break;
      case "display": {
        const bits = [PRINT, HIDDEN, 0, NO_VIEW | PRINT][Number(value)];
        if (bits !== undefined) widgetFlags((f) => (f & ~(HIDDEN | PRINT | NO_VIEW)) | bits);
        break;
      }
      case "textColor":
      case "textSize": {
        for (const widget of field.widgets) {
          const now = appearance(str(widget.getInheritable("DA")) ?? "");
          const size = prop === "textSize" ? Math.max(0, Math.min(1000, Number(value) || 0)) : now.size;
          const rgb = prop === "textColor" ? components(value) : now.colour.slice(1).map(Number);
          const da = daOf(now.font, size, rgb.length ? rgb : [0]);
          if (str(widget.getInheritable("DA")) === da) continue;
          widget.put("DA", d.newString(da));
          this.dirtyLooks.add(widget);
          this.changed = true;
        }
        break;
      }
      case "fillColor":
      case "borderColor":
      case "strokeColor": {
        const key = prop === "fillColor" ? "BG" : "BC";
        const c = components(value);
        for (const widget of field.widgets) {
          if (JSON.stringify(items(widget.get("MK", key)).map((o) => num(o))) === JSON.stringify(c)) continue;
          if (!widget.get("MK").isDictionary()) widget.put("MK", d.newDictionary());
          if (c.length) widget.get("MK").put(key, this.array(c));
          else widget.get("MK").delete(key);
          this.dirtyLooks.add(widget);
          this.changed = true;
        }
        break;
      }
      case "caption":
        for (const widget of field.widgets) {
          if (!widget.get("MK").isDictionary()) widget.put("MK", d.newDictionary());
          widget.get("MK").put("CA", d.newString(String(value)));
        }
        look();
        break;
      case "items": {
        if (field.type !== "Ch") return;
        const list = (Array.isArray(value) ? value : []).slice(0, 10_000).map((item) => (Array.isArray(item) ? [String(item[0]), String(item[1] ?? item[0])] : [String(item), String(item)]));
        field.node.put("Opt", this.array(list.map(([label, v]) => (label === v ? d.newString(v) : this.array([d.newString(v), d.newString(label)])))));
        field.node.delete("I");
        const now = [valueOf(field)].flat()[0];
        if (!list.some(([, v]) => v === now)) field.node.put("V", d.newString(""));
        this.dirtyValues.add(field.name);
        this.changed = true;
        break;
      }
      default:
        this.effect({ kind: "refused", name: `set Field.${prop}` });
    }
  }

  private words(page: number): string[] {
    this.host.checkCopy();
    const loaded = this.doc.loadPage(page);
    const text = loaded.toStructuredText("");
    try {
      return text.asText().split(/\s+/).filter((w) => w);
    } finally {
      text.destroy();
      loaded.destroy();
    }
  }

  /** One call from the sandbox. What comes from there is checked here: a script can pass anything. */
  private call(op: string, args: unknown[]): unknown {
    const [a, b, c] = args;
    const d = this.doc;
    switch (op) {
      case "alert": {
        const message = String(a).slice(0, MAX_TEXT);
        const title = String(b).slice(0, 200);
        const type = c === 1 || c === 2 || c === 3 ? c : 0;
        /* The default button: OK for the first two kinds, Yes for those that ask. */
        const fallback = type >= 2 ? 4 : 1;
        // An alert with only OK waits for nothing: it is shown once the run is over.
        const got = type ? this.ask({ kind: "alert", message, title, type }) : "default";
        if (got === "default") this.effect({ kind: "alert", message, title });
        return typeof got === "object" ? Number(got.answer) || fallback : fallback;
      }
      case "response": {
        const message = String(a).slice(0, MAX_TEXT);
        const initial = String(c).slice(0, MAX_TEXT);
        const got = this.ask({ kind: "response", message, title: String(b).slice(0, 200), initial });
        if (got === "default") this.effect({ kind: "console", text: `app.response: ${message}. The program used the default answer, ${JSON.stringify(initial)}.` });
        if (typeof got !== "object") return initial;
        return got.answer === null ? null : String(got.answer);
      }
      case "timer": {
        if (this.muted) return 0;
        if (this.host.timers.size + this.newTimers.size - this.clearedTimers.size >= MAX_TIMERS) {
          this.error("Timers", "A script set too many timers. The program did not start this one.");
          return 0;
        }
        const id = ++this.host.lastTimer;
        this.newTimers.set(id, { code: String(a).slice(0, MAX_VALUE), delay: Math.max(MIN_DELAY, Math.min(2 ** 31 - 1, Number(b) || 0)), repeat: !!c });
        return id;
      }
      case "clearTimer": {
        const id = Number(a);
        if (!this.newTimers.delete(id)) this.clearedTimers.add(id);
        return;
      }
      case "persistent":
        if (this.reported.has("persistent")) return;
        this.reported.add("persistent");
        return this.effect({ kind: "console", text: "The program ignored global.setPersistent. It keeps values only while the document is open." });
      case "typing":
        return keystrokeAllowed(a as FieldFormat, String(b));
      case "console":
        return this.effect({ kind: "console", text: String(a).slice(0, MAX_TEXT) });
      case "consoleClear":
        return this.effect({ kind: "consoleClear" });
      case "refused":
        return this.effect({ kind: "refused", name: String(a).slice(0, 100) });
      case "url":
        return this.effect({ kind: "refused", name: String(a).slice(0, 100), url: String(b).slice(0, 2000) });
      case "numPages":
        return d.countPages();
      case "pageNum": {
        const last = [...this.host.effects].reverse().find((e) => e.kind === "goTo");
        return last?.kind === "goTo" ? last.page : this.host.page;
      }
      case "setPageNum":
        return this.effect({ kind: "goTo", page: Math.max(0, Math.min(d.countPages() - 1, Math.floor(Number(a)) || 0)) });
      case "fileName":
        return this.host.fileName;
      case "dirty":
        return this.changed;
      case "info": {
        const out: Record<string, string> = {};
        for (const key of ["Title", "Author", "Subject", "Keywords", "Creator", "Producer"]) out[key] = d.getMetaData("info:" + key) ?? "";
        return out;
      }
      case "pageBox": {
        const page = d.findPage(this.checkPage(b));
        const box = (name: string) => {
          const v = page.getInheritable(name + "Box");
          return v.isArray() && v.length === 4 ? items(v).map((o) => num(o)) : null;
        };
        const r = box(String(a)) ?? box("Crop") ?? box("Media") ?? [0, 0, 612, 792];
        return [Math.min(r[0], r[2]), Math.max(r[1], r[3]), Math.max(r[0], r[2]), Math.min(r[1], r[3])];
      }
      case "rotation":
        return num(d.findPage(this.checkPage(a)).getInheritable("Rotate"));
      case "numWords":
        return this.words(this.checkPage(a)).length;
      case "word": {
        const word = this.words(this.checkPage(a))[Number(b)] ?? "";
        return c ? word.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, "") : word;
      }
      case "fieldNames":
        return this.fields().map((f) => f.name);
      case "field": {
        const found = this.named(String(a));
        if (!found.length) return null;
        return { name: String(a), type: found[0].name === a ? typeName(found[0]) : "" };
      }
      case "children":
        return this.named(String(a)).map((f) => f.name);
      case "get": {
        const found = this.named(String(a));
        return found.length ? this.get(found[0], String(b)) : null;
      }
      case "set":
        for (const field of this.named(String(a))) this.set(field, String(b), c);
        return;
      case "check":
      case "isChecked": {
        const field = this.named(String(a))[0];
        if (!field || !isToggle(field)) return false;
        const widget = field.widgets[Number(b) || 0];
        if (!widget) return false;
        const state = onStates(widget)[0] ?? "Yes";
        if (op === "isChecked") return str(widget.get("AS")) === state;
        const value = choices(field)[Number(b) || 0]?.[1] ?? state;
        return this.setValue(field, c ? value : "Off");
      }
      case "reset": {
        if (!this.mayWrite()) return;
        const names = Array.isArray(a) ? a.map(String) : undefined;
        if (formData.resetForm(d, names)) {
          this.changed = this.valuesWritten = true;
          for (const f of this.fields()) if (!names || names.some((n) => f.name === n || f.name.startsWith(n + "."))) this.dirtyValues.add(f.name);
        }
        return;
      }
      case "calculateNow":
        this.calculateAsked = this.mayWrite();
        return;
      case "calculating":
        return this.calculating;
      case "setCalculating":
        this.calculating = !!a;
        return;
      case "format": {
        const shown = formatValue(a as FieldFormat, String(b));
        return { text: shown.text, red: !!shown.red };
      }
      case "checkValue": {
        const format = a as FieldFormat;
        return checkValue(format, b as FieldValidation, String(c));
      }
      case "makeNumber":
        return makeNumber(String(a));
      case "readDate":
        return readMoment(String(a), String(b), false);
      case "simple": {
        const names = (Array.isArray(b) ? b : []).map(String);
        const op = (["SUM", "PRD", "AVG", "MIN", "MAX"] as const).find((o) => o === a);
        if (!op) throw new Error("The operation is not known.");
        const fields = names.flatMap((n) => this.named(n).map((f) => f.name));
        return evaluate({ kind: "simple", op, fields }, (name) => {
          const field = this.named(name)[0];
          return field ? [valueOf(field)].flat()[0] ?? "" : "";
        });
      }
      default:
        throw new Error("The call is not known.");
    }
  }
}
