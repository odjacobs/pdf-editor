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
import type { EngineContext } from "./context";
import { addDocumentScript, chainScripts, documentScripts, inventory, removeAllScripts, renameDocumentScript, scriptsAt, setScript } from "./scripts-doc";
import { withCustomScripts } from "./scripts-hooks";
import { NOT_READY, scriptsReady } from "./scripts-runtime";
import { Session, type Host } from "./scripts-session";
import type { ScriptClickable, ScriptRun, ScriptsApi } from "./scripts-types";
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
    state = { enabled: true, openPending: false, session: null, effects: [], fileName: "", page: 0, timeLimit: DEFAULT_TIME_LIMIT, checkCopy: () => ctx.checkAllowed("copy") };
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
}

/** Run an edit's changes with the document's field scripts answering, and draw what they changed. */
export function duringEdit(ctx: EngineContext, d: Doc, work: () => void): void {
  const state = stateOf(ctx);
  if (!state.enabled || state.session) return work();
  const session = (state.session = new Session(state, d));
  try {
    withCustomScripts(session, () => {
      work();
      session.flush();
    });
  } finally {
    session.dispose();
    state.session = null;
  }
}

/** Thrown to drop an edit in which the scripts changed nothing. */
const NOTHING = new Error("The scripts changed nothing");

const str = (o: Obj): string | undefined => (o.isString() ? o.asString() : o.isName() ? o.asName() : undefined);
const items = (o: Obj): Obj[] => (o.isArray() ? Array.from({ length: o.length }, (_, i) => o.get(i)) : []);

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
            if (!session.changed) throw NOTHING;
          },
          false,
        );
      } catch (err) {
        if (err !== NOTHING) throw err;
      }
    } else {
      const session = new Session(state, ctx.doc(), false);
      try {
        withCustomScripts(session, () => body(session));
      } finally {
        session.dispose();
      }
    }
    return { info, effects: drain() };
  }

  const nothing = (): ScriptRun => ({ info: null, effects: drain() });

  const change = (name: string, make: (d: Doc) => void, removes = false) => ctx.edit(name, make, false, removes);

  /** The annotations of a page that run a script when clicked, with the script's actions. */
  function clickables(page: number): (ScriptClickable & { annot: Obj; field?: string })[] {
    const d = ctx.doc();
    if (!Number.isInteger(page) || page < 0 || page >= d.countPages()) return [];
    const object = d.findPage(page);
    const annots = object.get("Annots");
    const out: (ScriptClickable & { annot: Obj; field?: string })[] = [];
    let transform: number[] | undefined;
    items(annots).forEach((annot, at) => {
      if (!annot.isDictionary() || !chainScripts(clickAction(annot)).length) return;
      const subtype = str(annot.get("Subtype"));
      let field: string | undefined;
      if (subtype === "Widget") {
        // Only push buttons: a click on a check box or a text field has its own meaning.
        const type = str(annot.getInheritable("FT"));
        const flags = annot.getInheritable("Ff");
        if (type !== "Btn" || !(flags.isNumber() && flags.asNumber() & (1 << 16))) return;
        const parts: string[] = [];
        for (let node = annot, depth = 0; node.isDictionary() && depth < 32; node = node.get("Parent"), depth++) {
          const part = str(node.get("T"));
          if (part !== undefined) parts.unshift(part);
        }
        field = parts.join(".");
      }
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
      out.push({ id, bounds, label: field ? `Button ${field}` : `${subtype === "Link" ? "Link" : "Annotation"} that runs a script`, annot, field });
    });
    return out;
  }

  /** What a click carries out: the mouse-up action when there is one, else /A. */
  const clickAction = (annot: Obj): Obj => (annot.get("AA", "U").isDictionary() ? annot.get("AA", "U") : annot.get("A"));

  return {
    scriptInventory() {
      ctx.checkAllowed("copy");
      return inventory(ctx.doc());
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
      if (page !== undefined) state.page = page;
      if (fileName !== undefined) state.fileName = fileName;
      if (timeLimit !== undefined) state.timeLimit = Math.max(10, timeLimit);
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
      state.openPending = false;
      return run((session) => {
        session.open();
        for (const script of scripts) session.run(script, "When opened", { name: "Open", type: "Doc" });
      });
    },

    runPageScripts(closing, opening) {
      if (!state.enabled) return nothing();
      const d = ctx.doc();
      const of = (page: number | null, trigger: "O" | "C") =>
        page === null || page < 0 || page >= d.countPages()
          ? []
          : scriptsAt(d, { kind: "pageAction", page, trigger }).map((script) => ({ script, page, name: trigger === "O" ? "Open" : "Close" }));
      const scripts = [...of(closing, "C"), ...of(opening, "O")];
      if (!scripts.length) return nothing();
      return run((session) => {
        for (const { script, page, name } of scripts) session.run(script, `Page ${page + 1}: ${name}`, { name, type: "Page" });
      });
    },

    scriptClickables(page) {
      return state.enabled ? clickables(page).map(({ id, bounds, label }) => ({ id, bounds, label })) : [];
    },

    runClickScript(page, id) {
      if (!state.enabled) return nothing();
      const found = clickables(page).find((c) => c.id === id);
      if (!found) throw new Error("There is no script to run there any more.");
      const scripts = chainScripts(clickAction(found.annot));
      const { field, label } = found;
      return run((session) => {
        for (const script of scripts) session.run(script, label, { name: "Mouse Up", type: field ? "Field" : "Link", target: field });
      });
    },

    runConsole(code) {
      if (!state.enabled) throw new Error("Document scripts are turned off. Turn on Run document scripts to use the console.");
      return run((session) => session.console(code));
    },

    takeScriptEffects: drain,
  };
}
