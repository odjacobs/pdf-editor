/// Types for document JavaScript: the scripts a document carries, editing them and running them. Lengths are in points; page geometry is in page space
/// (origin at the page's top-left, y down), as in types.ts.
import type { DocInfo, Rect } from "./types";

/** What sets off a field's or a widget's script: its /AA entry, or "A" for the widget's own action (a click). */
export type FieldTrigger = "K" | "F" | "V" | "C";
export type WidgetTrigger = "A" | "U" | "D" | "E" | "X" | "Fo" | "Bl" | "PO" | "PC" | "PV" | "PI";
/** The document's own events: will close, will save, did save, will print, did print. */
export type DocumentTrigger = "WC" | "WS" | "DS" | "WP" | "DP";

/**
 * Where a script is. An action can be followed by others; `part` counts the
 * JavaScript ones among them from 0 (the only one, almost always).
 */
export type ScriptTarget =
  | { kind: "document"; name: string }
  | { kind: "open"; part?: number }
  | { kind: "docAction"; trigger: DocumentTrigger; part?: number }
  | { kind: "pageAction"; page: number; trigger: "O" | "C"; part?: number }
  | { kind: "field"; name: string; trigger: FieldTrigger; part?: number }
  /** `id` is the widget's number, as getFields gives it. */
  | { kind: "widget"; page: number; id: number; trigger: WidgetTrigger; part?: number }
  | { kind: "bookmark"; path: number[]; part?: number }
  /** A link, or another annotation with an action. `id` is its object number; when it is not an object of its own, -(its place in the page's list + 1). */
  | { kind: "annot"; page: number; id: number; trigger: "A" | WidgetTrigger; part?: number };

/** One script the document holds. */
export interface ScriptEntry {
  target: ScriptTarget;
  /** Which part of the document it belongs to, for grouping. */
  group: "document" | "actions" | "pages" | "fields" | "bookmarks" | "links";
  /** What holds it, such as "Field total" or "Page 2". */
  where: string;
  /** What it is, such as "Calculate" or a document-level script's name. */
  name: string;
  script: string;
}

/** Something a script asked to show or to do, for the window to deal with after the script has ended. */
export type ScriptEffect =
  | { kind: "alert"; message: string; title: string }
  | { kind: "console"; text: string }
  | { kind: "consoleClear" }
  | { kind: "goTo"; page: number }
  /** A call that would reach outside the document; nothing was done. `url` is the address for launchURL. */
  | { kind: "refused"; name: string; url?: string }
  | { kind: "error"; where: string; message: string };

/** What running a script did. */
export interface ScriptRun {
  /** The document's new state when a script changed it (one undo step); otherwise null. */
  info: DocInfo | null;
  effects: ScriptEffect[];
}

export interface ScriptSettings {
  /** Whether document scripts are run at all. */
  enabled: boolean;
  /** The file's name, which scripts can ask for. */
  fileName?: string;
  /** The page being looked at, counted from 0, which scripts can ask for. */
  page?: number;
  /** How long one script may run, in milliseconds. */
  timeLimit?: number;
}

/** A place on a page that runs a script when clicked: a push button or a link. */
export interface ScriptClickable {
  id: number;
  bounds: Rect;
  label: string;
}

/** What the engine does for document JavaScript: the scripts a document carries, editing them and running them. */
export interface ScriptsApi {
  /** Every script in the document. Needs the right to copy from it. */
  scriptInventory(): ScriptEntry[];
  /** How many scripts the document holds, and whether they are run. */
  scriptStatus(): { count: number; enabled: boolean; ready: boolean };
  /** Change the script at a place, add one there, or with null remove it. One undo step. */
  setScript(target: ScriptTarget, script: string | null): DocInfo;
  addDocumentScript(name: string, script: string): DocInfo;
  renameDocumentScript(name: string, newName: string): DocInfo;
  removeAllScripts(): DocInfo;

  setScriptSettings(settings: ScriptSettings): void;
  /** Run the document-level scripts and the open action; does nothing after the first time for an opened document. */
  runOpenScripts(): ScriptRun;
  /** Run the close script of the page left and the open script of the page come to. */
  runPageScripts(closing: number | null, opening: number | null): ScriptRun;
  /** The push buttons and links of a page that run a script when clicked. */
  scriptClickables(page: number): ScriptClickable[];
  runClickScript(page: number, id: number): ScriptRun;
  /** Run typed-in code against the open document. */
  runConsole(code: string): ScriptRun;
  /** What scripts run by edits (filling fields in, mostly) asked to show since this was last called. */
  takeScriptEffects(): ScriptEffect[];
}
