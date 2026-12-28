/// The shapes of batch actions: a saved list of steps, what a step is, and
/// what a step is given while it runs. Nothing here touches the screen, so
/// that actions can be run and tested against the engine directly.
import type { Reader } from "../ocr/reader";
import type { DocInfo, EngineApi, EngineMethod, OcrLanguage, Rgb, SecuritySettings } from "../engine/types";

/** An engine as a step sees it: the app's EngineClient, a worker of the run's own, or in tests the engine itself. */
export interface ActionEngine {
  call<K extends EngineMethod>(method: K, ...args: Parameters<EngineApi[K]>): Promise<ReturnType<EngineApi[K]>>;
  dispose(): void;
}

// ---- Settings --------------------------------------------------------------

/** A value a step keeps: plain data that survives being written as JSON. */
export type Value = string | number | boolean | Rgb | string[];
export type Settings = Record<string, Value>;

/**
 * One setting of a step, described rather than drawn: the editor makes the
 * form from these, and imported actions are checked against them.
 */
export type Field = {
  key: string;
  label: string;
  description?: string;
  /** Show the field only when this says so. */
  when?: (settings: Settings) => boolean;
} & (
  | { kind: "number"; initial: number; min: number; max: number; whole?: boolean }
  | { kind: "text"; initial: string; lines?: boolean }
  | { kind: "check"; initial: boolean }
  | { kind: "choice"; initial: string; options: { value: string; label: string }[] }
  | { kind: "choices"; initial: string[]; options: { value: string; label: string }[] }
  | { kind: "color"; initial: Rgb; paper?: boolean }
  /** A picture, kept in the action as base64. */
  | { kind: "picture"; initial: string }
);

// ---- Steps -----------------------------------------------------------------

/** Something a step needs from the user each time it runs. It is never kept in the action. */
export interface RunInput {
  key: string;
  kind: "password" | "file";
  label: string;
  /** For a file: what the file chooser offers. */
  accept?: string;
  optional?: boolean;
  /** A password being set, not one already there: typed twice, since a slip would lock the files. */
  repeat?: boolean;
}

export interface InputFile {
  name: string;
  bytes: Uint8Array;
}

/** What a step is given while it runs, besides the engine and its settings. */
export interface StepContext {
  /** The document's file name. */
  fileName: string;
  /** Today, as a header or footer writes it. */
  dateText: string;
  /** Every page of the document as it now is, counted from 0. */
  pages(): Promise<number[]>;
  /** Say that something did not happen as asked, without stopping. */
  warn(text: string): void;
  /** Tell the run that the document has been edited, with its new state. */
  changed(info: DocInfo): void;
  /** A file made beside the document: an export, a part of a split. */
  output(name: string, bytes: Uint8Array): Promise<void>;
  /** Go on with this file in place of the document, as after making it smaller. */
  replace(bytes: Uint8Array): Promise<void>;
  /** The document has been given its permissions password, which opens later copies of it too. */
  unlocked(password: string): void;
  /** Protection to give the document when the run writes it (null: take it off). */
  protect(settings: SecuritySettings | null): void;
  /** What the user gave for one of this step's run inputs. */
  password(key: string): string | undefined;
  file(key: string): InputFile | undefined;
  /** Numbers that run on from one file to the next, such as Bates numbers. */
  carried(key: string): number | undefined;
  carry(key: string, value: number): void;
  openReader(language: OcrLanguage): Promise<Reader>;
  /** Throw if the user has asked the run to stop. */
  checkStop(): void;
}

/** A kind of step: everything about it, in one place. */
export interface StepKind {
  type: string;
  label: string;
  group: "Pages" | "Add to pages" | "Protect" | "Forms and comments" | "Create and convert" | "Files";
  fields: Field[];
  /** The settings in one line. */
  summary(settings: Settings): string;
  /** What is wrong with the settings, in words; null when they can be used. */
  problem?(settings: Settings): string | null;
  inputs?(settings: Settings): RunInput[];
  /** Do the step; resolves to what was done, in words. */
  run(engine: ActionEngine, settings: Settings, context: StepContext): Promise<string>;
}

// ---- Actions ---------------------------------------------------------------

export interface Step {
  type: string;
  settings: Settings;
}

export interface OutputRule {
  /** Over the file itself, as a new file beside it, or into a folder chosen when the action runs. */
  to: "same" | "beside" | "folder";
  prefix: string;
  suffix: string;
}

export interface Action {
  id: string;
  name: string;
  description: string;
  steps: Step[];
  /** What it runs on unless told otherwise when run. */
  input: "open" | "files";
  output: OutputRule;
  /** What to do with a file that needs a password to open. */
  protectedFiles: "ask" | "skip" | "stop";
  /** What to do when a step fails on one of several files. */
  onFailure: "continue" | "stop";
  /** One that comes with the app: it can be copied but not changed. */
  builtIn?: boolean;
}

// ---- The log ---------------------------------------------------------------

export interface FileLog {
  name: string;
  status: "done" | "failed" | "skipped" | "stopped";
  /** What each step did. */
  done: string[];
  warnings: string[];
  error?: string;
  /** The files written, as the user would know them. */
  outputs: string[];
  milliseconds: number;
}

export interface Progress {
  /** Counted from 0. */
  file: number;
  files: number;
  fileName: string;
  step: number;
  steps: number;
  stepLabel: string;
}
