/// Scripts: the engine's part of document JavaScript: the scripts a document
/// carries, editing them and running them.
///
/// When scripts run. A field's own keystroke, validate, calculate and format
/// scripts run as part of the edit that sets them off: the engine wraps every
/// edit in duringEdit, and form-run.ts and form-edit.ts call back through
/// scripts-hooks.ts, so what a script changes is one undo step with what
/// triggered it. The others (opening the document, turning a page, a click,
/// the console) are asked for by the window.
import type * as MuPDF from "mupdf";
import { UNCHANGED, type EngineContext } from "./context";
import { keystrokeAllowed, readScripts } from "./form-script";
import * as formRun from "./form-run";
import { addDocumentScript, chainScripts, documentScripts, fieldName, inventory, removeAllScripts, renameDocumentScript, scriptPlaces, scriptsAt, setScript } from "./scripts-doc";
import { withCustomScripts } from "./scripts-hooks";
import { NOT_READY, scriptsReady } from "./scripts-runtime";
import { Session, type Host } from "./scripts-session";
import type { DocumentTrigger, KeyResult, ScriptClickable, ScriptedTrigger, ScriptRun, ScriptsApi } from "./scripts-types";
import type { Rect } from "./types";

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;

const DEFAULT_TIME_LIMIT = 1000;

interface State extends Host {
  enabled: boolean;
  /** An opened document whose open scripts have not run yet. */
  openPending: boolean;
  session: Session | null;
}

const states = new WeakMap<EngineContext, State>();

function stateOf(ctx: EngineContext): State {
  let state = states.get(ctx);
  if (!state) {
    state = {
      enabled: true,
      openPending: false,
      session: null,
      effects: [],
      fileName: "",
      page: 0,
      timeLimit: DEFAULT_TIME_LIMIT,
      checkCopy: () => ctx.checkAllowed("copy"),
      answers: null,
      timers: new Map(),
      lastTimer: 0,
    };
    states.set(ctx, state);
  }
  return state;
}

/** The engine has opened a document. */
export function documentOpened(ctx: EngineContext): void {
  const state = stateOf(ctx);
  state.openPending = true;
  state.effects = [];
  state.page = 0;
  state.answers = null;
  state.globals = undefined;
  state.timers.clear();
}

/** Run an edit's changes with the document's field scripts answering, and draw what they changed. */
export function duringEdit(ctx: EngineContext, d: Doc, work: () => void): void {
  const state = stateOf(ctx);
  if (!state.enabled || state.session) return work();
  const session = (state.session = new Session(state, d));
  const said = state.effects.length;
  try {
    withCustomScripts(session, () => {
      try {
        work();
      } catch (err) {
        // A value refused because a question got its default is asked about first.
        session.throwIfAsking();
        throw err;
      }
      session.throwIfAsking();
      session.keep();
      session.flush();
    });
  } catch (err) {
    // What a run that is to be made again had to say is said by the run that stands.
    if (session.question) state.effects.length = said;
    throw err;
  } finally {
    session.dispose();
    state.session = null;
    state.answers = null;
  }
}

/** A check box or radio button has just been clicked, within the edit that did it: its mouse-up script. */
export function afterToggle(ctx: EngineContext, page: number, id: number): void {
  const { session, enabled } = stateOf(ctx);
  if (!enabled || !session || !scriptsReady()) return;
  const annot = items(ctx.doc().findPage(page).get("Annots")).find((a) => a.isIndirect() && a.asIndirect() === id);
  if (!annot) return;
  const scripts = chainScripts(clickAction(annot));
  if (!scripts.length) return;
  const name = fieldName(annot);
  for (const script of scripts) session.run(script, `Field ${name}: Mouse up`, { name: "Mouse Up", type: "Field", target: name });
}

const str = (o: Obj): string | undefined => (o.isString() ? o.asString() : o.isName() ? o.asName() : undefined);
const items = (o: Obj): Obj[] => (o.isArray() ? Array.from({ length: o.length }, (_, i) => o.get(i)) : []);
const num = (o: Obj) => (o.isNumber() ? o.asNumber() : 0);

/** What a click carries out: the mouse-up action when there is one, else /A. */
const clickAction = (annot: Obj): Obj => (annot.get("AA", "U").isDictionary() ? annot.get("AA", "U") : annot.get("A"));
const actionFor = (annot: Obj, trigger: ScriptedTrigger): Obj => (trigger === "U" ? clickAction(annot) : annot.get("AA", trigger));

const EVENTS: Record<Exclude<ScriptedTrigger, "K">, string> = { U: "Mouse Up", D: "Mouse Down", E: "Mouse Enter", X: "Mouse Exit", Fo: "Focus", Bl: "Blur" };
const DOCUMENT_EVENTS: Record<DocumentTrigger, [string, string]> = {
  WC: ["WillClose", "Before closing"],
  WS: ["WillSave", "Before saving"],
  DS: ["DidSave", "After saving"],
  WP: ["WillPrint", "Before printing"],
  DP: ["DidPrint", "After printing"],
};

const READ_ONLY = 1;
const PUSHBUTTON = 1 << 16;

interface Scripted extends ScriptClickable {
  annot: Obj;
  /** The field's name, for a widget. */
  field?: string;
  /** A field that is filled in where it stands, and so is not drawn over. */
  fillable: boolean;
}

export function scriptsApi(ctx: EngineContext): ScriptsApi {
  const state = stateOf(ctx);
  const drain = () => state.effects.splice(0);

  /** Run scripts now, as one undo step when they change something. */
  function run(body: (session: Session) => void): ScriptRun {
    if (!scriptsReady()) throw new Error(NOT_READY);
    let writable = true;
    try {
      ctx.checkAllowed("form-fill");
    } catch {
      writable = false;
    }
    let info = null;
    if (writable) {
      try {
        info = ctx.edit(
          "Fill in field",
          () => {
            const session = state.session!;
            body(session);
            session.finish();
            session.throwIfAsking();
            session.keep();
            if (!session.changed) throw UNCHANGED;
          },
          false,
        );
      } catch (err) {
        if (err !== UNCHANGED) throw err;
      }
    } else {
      const session = new Session(state, ctx.doc(), false);
      const said = state.effects.length;
      try {
        withCustomScripts(session, () => body(session));
        session.throwIfAsking();
        session.keep();
      } catch (err) {
        if (session.question) state.effects.length = said;
        throw err;
      } finally {
        session.dispose();
        state.answers = null;
      }
    }
    return { info, effects: drain() };
  }

  const nothing = (): ScriptRun => {
    state.answers = null;
    return { info: null, effects: drain() };
  };

  const change = (name: string, make: (d: Doc) => void, removes = false) => ctx.edit(name, make, false, removes);

  const pageThere = (d: Doc, page: number | null): page is number => page !== null && Number.isInteger(page) && page >= 0 && page < d.countPages();

  /** The annotations of a page that have scripts for the page to set off. */
  function scripted(page: number): Scripted[] {
    const d = ctx.doc();
    if (!pageThere(d, page)) return [];
    const annots = d.findPage(page).get("Annots");
    const out: Scripted[] = [];
    let transform: number[] | undefined;
    items(annots).forEach((annot, at) => {
      if (!annot.isDictionary()) return;
      const triggers = (Object.keys(EVENTS) as ScriptedTrigger[]).filter((t) => chainScripts(actionFor(annot, t)).length);
      const widget = str(annot.get("Subtype")) === "Widget";
      let fillable = false;
      if (widget) {
        const flags = num(annot.getInheritable("Ff"));
        fillable = !(flags & READ_ONLY) && !(str(annot.getInheritable("FT")) === "Btn" && flags & PUSHBUTTON);
        // Typing goes by the field's own dictionary: the widget itself, or what it is a kid of.
        const node = annot.get("T").isNull() && annot.get("Parent").isDictionary() ? annot.get("Parent") : annot;
        if (fillable && chainScripts(node.get("AA", "K")).length) triggers.push("K");
      }
      if (!triggers.length) return;
      const rect = annot.get("Rect");
      if (!rect.isArray() || rect.length < 4) return;
      if (!transform) {
        const loaded = d.loadPage(page) as MuPDF.PDFPage;
        transform = loaded.getTransform();
        loaded.destroy();
      }
      const [a, b, c, e, f, g] = transform;
      const [x0, y0, x1, y1] = [0, 1, 2, 3].map((k) => rect.get(k).asNumber());
      const xs = [a * x0 + c * y0 + f, a * x1 + c * y1 + f];
      const ys = [b * x0 + e * y0 + g, b * x1 + e * y1 + g];
      const bounds: Rect = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      const id = annot.isIndirect() ? annot.asIndirect() : -(at + 1);
      const field = widget ? fieldName(annot) : undefined;
      const label = field !== undefined ? `Button ${field}` : `${str(annot.get("Subtype")) === "Link" ? "Link" : "Annotation"} that runs a script`;
      out.push({ id, bounds, label, triggers, annot, field, fillable });
    });
    return out;
  }

  /** Where a link leads besides running its script: the page to go to, or the address. */
  function follow(page: number, found: Scripted): void {
    const { annot } = found;
    const kind = str(annot.get("A", "S"));
    if (str(annot.get("Subtype")) !== "Link" || !(kind === "GoTo" || kind === "URI" || !annot.get("Dest").isNull())) return;
    const d = ctx.doc();
    const loaded = d.loadPage(page);
    const links = loaded.getLinks();
    try {
      const close = (r: number[]) => r.every((v, k) => Math.abs(v - found.bounds[k]) < 1);
      const link = links.find((l) => close(l.getBounds()));
      if (!link) return;
      if (link.isExternal()) state.effects.push({ kind: "openLink", uri: link.getURI() });
      else {
        const to = d.resolveLink(link);
        if (to >= 0) state.effects.push({ kind: "goTo", page: to });
      }
    } finally {
      for (const link of links) link.destroy();
      loaded.destroy();
    }
  }

  function runWidget(page: number, found: Scripted, trigger: Exclude<ScriptedTrigger, "K">): ScriptRun {
    const scripts = chainScripts(actionFor(found.annot, trigger));
    const { field, label } = found;
    if (!scripts.length) return nothing();
    return run((session) => {
      if (trigger === "U") follow(page, found);
      for (const script of scripts) {
        session.run(script, `${label}: ${EVENTS[trigger]}`, { name: EVENTS[trigger], type: field !== undefined ? "Field" : "Link", target: field });
      }
    });
  }

  return {
    scriptInventory() {
      ctx.checkAllowed("copy");
      return inventory(ctx.doc());
    },
    scriptPlaces() {
      ctx.checkAllowed("copy");
      return scriptPlaces(ctx.doc());
    },
    scriptStatus: () => ({ count: inventory(ctx.doc()).length, enabled: state.enabled, ready: scriptsReady() }),
    setScript: (target, script) => change(script === null ? "Remove script" : "Change script", (d) => setScript(d, target, script), script === null),
    addDocumentScript: (name, script) => change("Add document script", (d) => addDocumentScript(d, name, script)),
    renameDocumentScript: (name, newName) => change("Rename document script", (d) => renameDocumentScript(d, name, newName)),
    removeAllScripts: () =>
      change(
        "Remove all scripts",
        (d) => {
          if (!removeAllScripts(d)) throw new Error("This document has no scripts.");
        },
        true,
      ),

    setScriptSettings({ enabled, fileName, page, timeLimit }) {
      state.enabled = enabled;
      if (!enabled) state.timers.clear();
      if (page !== undefined) state.page = page;
      if (fileName !== undefined) state.fileName = fileName;
      if (timeLimit !== undefined) state.timeLimit = Math.max(10, timeLimit);
    },

    setScriptAnswers(answers) {
      state.answers = answers;
    },

    runOpenScripts() {
      if (!state.enabled || !state.openPending) return nothing();
      const d = ctx.doc();
      const scripts = scriptsAt(d, { kind: "open" });
      if (!scripts.length && !documentScripts(d).length) {
        state.openPending = false;
        return nothing();
      }
      if (!scriptsReady()) throw new Error(NOT_READY);
      const result = run((session) => {
        session.open();
        for (const script of scripts) session.run(script, "When opened", { name: "Open", type: "Doc" });
      });
      // Only now: a run that stopped to ask is made again.
      state.openPending = false;
      return result;
    },

    runPageScripts(closing, opening) {
      if (!state.enabled) return nothing();
      const d = ctx.doc();
      const scripts: { script: string; where: string; name: string; type: string; target?: string }[] = [];
      const page = (at: number, trigger: "O" | "C") => {
        const name = trigger === "O" ? "Open" : "Close";
        for (const script of scriptsAt(d, { kind: "pageAction", page: at, trigger })) scripts.push({ script, where: `Page ${at + 1}: ${name}`, name, type: "Page" });
      };
      /** What the page's widgets and links have for the page's being shown or left. */
      const annots = (at: number, triggers: [string, string][]) => {
        for (const annot of items(d.findPage(at).get("Annots"))) {
          if (!annot.isDictionary() || !annot.get("AA").isDictionary()) continue;
          const widget = str(annot.get("Subtype")) === "Widget";
          for (const [key, name] of triggers) {
            for (const script of chainScripts(annot.get("AA", key))) {
              scripts.push({ script, where: `Page ${at + 1}: ${name}`, name, type: widget ? "Field" : "Link", target: widget ? fieldName(annot) : undefined });
            }
          }
        }
      };
      if (pageThere(d, closing)) {
        annots(closing, [["PI", "InView"], ["PC", "Close"]]);
        page(closing, "C");
      }
      if (pageThere(d, opening)) {
        page(opening, "O");
        annots(opening, [["PO", "Open"], ["PV", "OutView"]]);
      }
      if (!scripts.length) return nothing();
      return run((session) => {
        for (const { script, where, name, type, target } of scripts) session.run(script, where, { name, type, target });
      });
    },

    runDocumentScripts(trigger) {
      if (!state.enabled) return nothing();
      const scripts = scriptsAt(ctx.doc(), { kind: "docAction", trigger });
      if (!scripts.length) return nothing();
      const [name, where] = DOCUMENT_EVENTS[trigger];
      return run((session) => {
        for (const script of scripts) session.run(script, where, { name, type: "Doc" });
      });
    },

    runBookmarkScript(path) {
      if (!state.enabled) return nothing();
      const scripts = scriptsAt(ctx.doc(), { kind: "bookmark", path });
      if (!scripts.length) return nothing();
      return run((session) => {
        for (const script of scripts) session.run(script, "Bookmark: Click", { name: "Mouse Up", type: "Bookmark" });
      });
    },

    scriptClickables(page) {
      if (!state.enabled) return [];
      return scripted(page)
        .filter((c) => !c.fillable && c.triggers.some((t) => t !== "K"))
        .map(({ id, bounds, label, triggers }) => ({ id, bounds, label, triggers }));
    },

    scriptFields(page) {
      if (!state.enabled) return [];
      return scripted(page)
        .filter((c) => c.fillable)
        .map(({ id, triggers }) => ({ id, triggers }));
    },

    runClickScript(page, id) {
      if (!state.enabled) return nothing();
      const found = scripted(page).find((c) => c.id === id);
      if (!found) throw new Error("There is no script to run there any more.");
      return runWidget(page, found, "U");
    },

    runWidgetScript(page, id, trigger) {
      if (!state.enabled) return nothing();
      const found = scripted(page).find((c) => c.id === id);
      return found ? runWidget(page, found, trigger) : nothing();
    },

    fieldKeystroke(page, id, key) {
      let { change, selStart, selEnd } = key;
      const said = (rc: boolean, ran: ScriptRun): KeyResult => ({ ...ran, rc, change, selStart, selEnd });
      if (!state.enabled) return said(true, nothing());
      const d = ctx.doc();
      const annot = items(pageThere(d, page) ? d.findPage(page).get("Annots") : d.newNull()).find((a) => a.isIndirect() && a.asIndirect() === id);
      if (!annot) return said(true, nothing());
      const script = formRun.fieldScripts(d, annot).keystroke;
      if (!script?.trim()) return said(true, nothing());
      const format = readScripts({ keystroke: script }).format;
      const merged = () => key.value.slice(0, selStart) + change + key.value.slice(selEnd);
      let rc = true;
      let ran: ScriptRun;
      if (format.kind === "custom") {
        const name = fieldName(annot);
        ran = run((session) => {
          const result = session.keystroke(script, name, key);
          // A script that fails refuses nothing, as in Acrobat.
          if (!result) return;
          rc = result.rc;
          change = result.change;
          const within = (n: number, fallback: number) => (Number.isInteger(n) && n >= 0 ? Math.min(n, key.value.length) : fallback);
          selStart = within(result.selStart, selStart);
          selEnd = Math.max(selStart, within(result.selEnd, selEnd));
        });
      } else {
        rc = keystrokeAllowed(format, merged());
        ran = nothing();
      }
      const limit = num(annot.getInheritable("MaxLen"));
      if (limit > 0 && merged().length > limit) change = change.slice(0, Math.max(0, change.length - (merged().length - limit)));
      return said(rc, ran);
    },

    runTimer(id) {
      const timer = state.enabled ? state.timers.get(id) : undefined;
      if (!timer) return nothing();
      const result = run((session) => {
        session.run(timer.code, "Timer", { name: "Exec", type: "App" });
      });
      // Only now: a run that stopped to ask is made again.
      if (!timer.repeat) state.timers.delete(id);
      return result;
    },

    stopTimers() {
      state.timers.clear();
    },

    runConsole(code) {
      if (!state.enabled) throw new Error("Document scripts are turned off. Turn on Run document scripts to use the console.");
      return run((session) => session.console(code));
    },

    takeScriptEffects: drain,
  };
}
