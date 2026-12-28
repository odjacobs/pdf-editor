/// Running an action: its steps in order, on the open document or on one file
/// after another, each in an engine that is not the open document's. Nothing
/// here knows about the screen or the disk: what to read and where to put
/// results is given in.
import { stepKind } from "./steps";
import type { Action, ActionEngine, FileLog, InputFile, OutputRule, Progress, StepContext } from "./types";
import type { Reader } from "../ocr/reader";
import { PASSWORD_REQUIRED, type DocInfo, type OcrLanguage, type SecuritySettings } from "../engine/types";

/** What the user gave before the run, by "step number.key" (see StepKind.inputs). */
export interface RunAnswers {
  passwords?: Record<string, string>;
  files?: Record<string, InputFile>;
}

export interface RunHost {
  /** A fresh engine, which the run disposes of. */
  newEngine(): ActionEngine;
  openReader(language: OcrLanguage): Promise<Reader>;
  answers?: RunAnswers;
  /** Ask for the password of protected files; asked at most once in a run. */
  askPassword?(fileName: string): Promise<string | null>;
  progress?(progress: Progress): void;
  stopped?(): boolean;
  dateText?: string;
}

export interface BatchInput {
  name: string;
  read(): Promise<Uint8Array>;
}

/** Where results go. Each resolves to what the file written is to be called in the log. */
export interface Sink<T extends BatchInput = BatchInput> {
  /** The document itself, under the name the output rule gives it. */
  result(input: T, name: string, bytes: Uint8Array): Promise<string>;
  /** A file made beside it: an export, a part of a split. */
  extra(input: T, name: string, bytes: Uint8Array): Promise<string>;
}

/** The name a result is written under. */
export function resultName(name: string, output: OutputRule): string {
  if (output.to === "same") return name;
  const dot = name.toLowerCase().endsWith(".pdf") ? name.length - 4 : name.length;
  return `${output.prefix}${name.slice(0, dot)}${output.suffix}.pdf`;
}

class Stopped extends Error {
  constructor() {
    super("The run stopped before this file was complete.");
  }
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A document going through the steps. */
interface Working {
  engine: ActionEngine;
  /** Whether `engine` is the run's own, to be disposed of, and not the open document's. */
  own: boolean;
  password?: string;
  /** The whole file as a step made it, while nothing has been done to it since. */
  made?: Uint8Array;
  changed: boolean;
  protection?: SecuritySettings | null;
  /** The open document's state after the last edit of it. */
  openInfo?: DocInfo;
}

async function runSteps(action: Action, working: Working, fileName: string, host: RunHost, log: FileLog, carried: Map<string, number>, output: StepContext["output"], at: Pick<Progress, "file" | "files">) {
  const checkStop = () => {
    if (host.stopped?.()) throw new Stopped();
  };
  for (const [index, step] of action.steps.entries()) {
    checkStop();
    const kind = stepKind(step.type);
    if (!kind) throw new Error(`There is no step with the name "${step.type}".`);
    host.progress?.({ ...at, fileName, step: index, steps: action.steps.length, stepLabel: kind.label });
    const context: StepContext = {
      fileName,
      dateText: host.dateText ?? new Date().toLocaleDateString(),
      // One label for each page: the cheapest way an engine has of saying how many there are.
      pages: async () => Array.from({ length: (await working.engine.call("pageLabels", 0, Number.MAX_SAFE_INTEGER)).length }, (_, i) => i),
      warn: (text) => log.warnings.push(`${kind.label}: ${text}`),
      changed(info) {
        working.changed = true;
        working.made = undefined;
        if (!working.own) working.openInfo = info;
      },
      output,
      async replace(bytes) {
        const engine = working.own ? working.engine : host.newEngine();
        if (!working.own) log.warnings.push(`${kind.label}: from this step, the program works on a new copy. The open document keeps the changes from the earlier steps.`);
        [working.engine, working.own] = [engine, true];
        try {
          await engine.call("open", bytes, working.password, false);
        } catch (err) {
          // The open document's own password is not known to the run.
          if (!reason(err).includes(PASSWORD_REQUIRED) || !host.askPassword) throw err;
          working.password = (await host.askPassword(fileName)) ?? undefined;
          await engine.call("open", bytes, working.password, false);
        }
        working.made = bytes;
        working.changed = true;
      },
      unlocked(password) {
        working.password = password;
      },
      protect(settings) {
        working.protection = settings;
        working.changed = true;
      },
      password: (key) => host.answers?.passwords?.[`${index}.${key}`] || undefined,
      file: (key) => host.answers?.files?.[`${index}.${key}`],
      carried: (key) => carried.get(`${index}.${key}`),
      carry: (key, value) => carried.set(`${index}.${key}`, value),
      openReader: (language) => host.openReader(language),
      checkStop,
    };
    try {
      log.done.push(`${kind.label}: ${await kind.run(working.engine, step.settings, context)}`);
    } catch (err) {
      if (err instanceof Stopped) throw err;
      throw new Error(`Step ${index + 1} (${kind.label}): ${reason(err)}`);
    }
  }
}

/** Give the document the protection a step asked for, after everything else: the steps before it work on it as it was. */
async function applyProtection(working: Working, log: FileLog, action: Action) {
  const { protection, engine } = working;
  if (protection === undefined) return;
  if (protection === null && !(await engine.call("security")).encrypted) return;
  if (protection && action.steps.some((s) => s.type === "standard")) log.warnings.push("A protected file does not meet PDF/A or PDF/X.");
  const info = await engine.call("setSecurity", protection);
  working.made = undefined;
  if (!working.own) working.openInfo = info;
}

/** The finished file's bytes; null when no step changed the document. */
async function finished(working: Working): Promise<Uint8Array | null> {
  if (!working.changed) return null;
  if (working.made) return working.made;
  const save = await working.engine.call("save");
  if (!save.bytes) throw new Error("The program cannot save the complete file.");
  return save.bytes;
}

/**
 * Run an action on the open document. Edits are ordinary ones, undone one by
 * one. A step that makes a new file (a smaller copy, PDF/A) carries on in an
 * engine of its own, and the result is handed to the sink as a new file.
 */
export async function runOnOpen(action: Action, engine: ActionEngine, fileName: string, host: RunHost, sink: Sink): Promise<{ log: FileLog; info?: DocInfo }> {
  const started = Date.now();
  const log: FileLog = { name: fileName, status: "done", done: [], warnings: [], outputs: [], milliseconds: 0 };
  const working: Working = { engine, own: false, changed: false };
  const input: BatchInput = { name: fileName, read: () => Promise.reject(new Error("The program does not read the open document from a file.")) };
  try {
    await runSteps(action, working, fileName, host, log, new Map(), async (name, bytes) => void log.outputs.push(await sink.extra(input, name, bytes)), { file: 0, files: 1 });
    await applyProtection(working, log, action);
    if (working.own) {
      const bytes = await finished(working);
      // Never over the open file from here: it is a new file, whatever the action's rule.
      const output: OutputRule = action.output.to === "same" ? { to: "beside", prefix: "", suffix: " (done)" } : action.output;
      if (bytes) log.outputs.push(await sink.result(input, resultName(fileName, output), bytes));
    }
  } catch (err) {
    log.status = err instanceof Stopped ? "stopped" : "failed";
    log.error = reason(err);
  } finally {
    if (working.own) working.engine.dispose();
    log.milliseconds = Date.now() - started;
  }
  return { log, info: working.openInfo };
}

/** Run an action on files, one after another. */
export async function runOnFiles<T extends BatchInput>(action: Action, inputs: T[], host: RunHost, sink: Sink<T>, logged?: (log: FileLog) => void): Promise<FileLog[]> {
  const logs: FileLog[] = [];
  let carried = new Map<string, number>();
  /** The password for protected files, once asked for. */
  let asked: { password: string | null } | undefined;
  let ended: string | null = null;

  for (const [n, input] of inputs.entries()) {
    const started = Date.now();
    const log: FileLog = { name: input.name, status: "done", done: [], warnings: [], outputs: [], milliseconds: 0 };
    if (ended || host.stopped?.()) {
      log.status = "skipped";
      log.error = ended ?? "You stopped the run.";
      logs.push(log);
      logged?.(log);
      continue;
    }
    const working: Working = { engine: host.newEngine(), own: true, changed: false };
    // Numbers move on only when a file is finished, so that a failed one leaves no gap.
    const mine = new Map(carried);
    try {
      host.progress?.({ file: n, files: inputs.length, fileName: input.name, step: 0, steps: action.steps.length, stepLabel: "Open file" });
      const bytes = await input.read();
      const opens = async (password?: string) => {
        try {
          await working.engine.call("open", bytes, password, false);
          working.password = password;
          return true;
        } catch (err) {
          if (reason(err).includes(PASSWORD_REQUIRED)) return false;
          throw err;
        }
      };
      if (!(await opens())) {
        // A password given to remove protection may well open the file too.
        const given = action.steps.flatMap((s, i) => (s.type === "unprotect" ? [host.answers?.passwords?.[`${i}.password`]] : [])).find(Boolean);
        let open = !!given && (await opens(given));
        if (!open && action.protectedFiles === "ask") {
          asked ??= { password: (await host.askPassword?.(input.name)) ?? null };
          open = !!asked.password && (await opens(asked.password));
        }
        if (!open) {
          log.status = action.protectedFiles === "stop" ? "failed" : "skipped";
          log.error = asked?.password ? "The password does not open this file." : "A password is necessary to open this file.";
          if (action.protectedFiles === "stop") ended = `The run stopped at ${input.name}. A password is necessary for that file.`;
        }
      }
      if (log.status === "done") {
        const extras: { name: string; bytes: Uint8Array }[] = [];
        // Held back until every step has worked, so a failed file leaves nothing behind.
        await runSteps(action, working, input.name, host, log, mine, async (name, made) => void extras.push({ name, bytes: made }), { file: n, files: inputs.length });
        await applyProtection(working, log, action);
        const result = await finished(working);
        if (result) log.outputs.push(await sink.result(input, resultName(input.name, action.output), result));
        for (const extra of extras) log.outputs.push(await sink.extra(input, extra.name, extra.bytes));
        carried = mine;
      }
    } catch (err) {
      log.status = err instanceof Stopped ? "stopped" : "failed";
      log.error = reason(err);
      if (log.status === "failed" && action.onFailure === "stop") ended = `The run stopped after ${input.name} failed.`;
    } finally {
      working.engine.dispose();
      log.milliseconds = Date.now() - started;
    }
    logs.push(log);
    logged?.(log);
  }
  return logs;
}
