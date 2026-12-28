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
  /** A link with a script was clicked and also leads to an address: the window asks before opening it. */
  | { kind: "openLink"; uri: string }
  /** app.setTimeOut or app.setInterval: the window is to call runTimer(id) after `delay` milliseconds, again and again with `repeat`. */
  | { kind: "timer"; id: number; delay: number; repeat: boolean }
  | { kind: "clearTimer"; id: number }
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

/**
 * A place on a page with scripts, to be drawn over the page: a push button, a
 * link, or a field that cannot be typed into.
 */
export interface ScriptClickable {
  id: number;
  bounds: Rect;
  label: string;
  triggers: ScriptedTrigger[];
}

/** What can be set off on a widget or a link from the page: a click ("U"), the mouse and the focus; "K" is typing into a field. */
export type ScriptedTrigger = "U" | "D" | "E" | "X" | "Fo" | "Bl" | "K";

/** A field that can be filled in and has scripts of its own for the page to set off. */
export interface ScriptedField {
  id: number;
  triggers: ScriptedTrigger[];
}

/** One change to the text being typed into a field, as event.change, event.selStart and event.selEnd have it. */
export interface KeyChange {
  /** The field's text before the change. */
  value: string;
  change: string;
  selStart: number;
  selEnd: number;
}

/** What the keystroke script made of a change: whether to make it, and the change to make. */
export interface KeyResult extends ScriptRun {
  rc: boolean;
  change: string;
  selStart: number;
  selEnd: number;
}

/** A question a script has asked, which the run waits on: app.alert with a choice of buttons, or app.response. */
export type ScriptQuestion =
  /** `type` is Acrobat's: 1 is OK and Cancel, 2 Yes and No, 3 Yes, No and Cancel. */
  | { kind: "alert"; message: string; title: string; type: 1 | 2 | 3 }
  | { kind: "response"; message: string; title: string; initial: string };

/** The button's number (1 OK, 2 Cancel, 3 No, 4 Yes), or what was typed (null when cancelled). */
export type ScriptAnswer = number | string | null;

/** What the error of a run that stopped to ask starts with; the question follows as JSON. */
export const NEEDS_ANSWER = "SCRIPT_QUESTION:";

/** The places a script can be added to, for choosing one. */
export interface ScriptPlaces {
  pages: number;
  fields: string[];
  widgets: { page: number; id: number; label: string }[];
  bookmarks: { path: number[]; label: string }[];
  links: { page: number; id: number; label: string }[];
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
  /** The push buttons, links and unfillable fields of a page that have scripts. */
  scriptClickables(page: number): ScriptClickable[];
  /** The fields of a page that can be filled in and have scripts for typing, the mouse or the focus. */
  scriptFields(page: number): ScriptedField[];
  runClickScript(page: number, id: number): ScriptRun;
  /** Run what a widget or link has for a trigger ("U" is the click). Does nothing when it has nothing. */
  runWidgetScript(page: number, id: number, trigger: Exclude<ScriptedTrigger, "K">): ScriptRun;
  /** Put one change typed into a field through its keystroke script, before it is made. */
  fieldKeystroke(page: number, id: number, change: KeyChange): KeyResult;
  /** The document's own events: will close, will save, did save, will print, did print. */
  runDocumentScripts(trigger: DocumentTrigger): ScriptRun;
  runBookmarkScript(path: number[]): ScriptRun;
  /** A timer a script set has come due. */
  runTimer(id: number): ScriptRun;
  stopTimers(): void;
  /**
   * Let the scripts run by the very next call ask questions, with the answers
   * given so far. That call then fails with NEEDS_ANSWER and the next question,
   * having changed nothing, until there are answers enough. Without this,
   * questions are answered with their default.
   */
  setScriptAnswers(answers: ScriptAnswer[] | null): void;
  scriptPlaces(): ScriptPlaces;
  /** Run typed-in code against the open document. */
  runConsole(code: string): ScriptRun;
  /** What scripts run by edits (filling fields in, mostly) asked to show since this was last called. */
  takeScriptEffects(): ScriptEffect[];
}
