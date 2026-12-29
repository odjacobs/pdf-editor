/// Actions themselves: making them, the ones that come with the app, and
/// writing them out as JSON and reading them back.
import { defaults, stepKind } from "./steps";
import type { Action, Field, Settings, Step, StepKind, Value } from "./types";

let made = 0;
export const newId = () => `action-${Date.now().toString(36)}-${(made++).toString(36)}`;

export function newStep(type: string, settings: Settings = {}): Step {
  const kind = stepKind(type);
  if (!kind) throw new Error(`There is no step with the name "${type}".`);
  return { type, settings: { ...defaults(kind), ...settings } };
}

export const newAction = (name = "New action"): Action => ({
  id: newId(),
  name,
  description: "",
  steps: [],
  input: "open",
  output: { to: "beside", prefix: "", suffix: " (done)" },
  protectedFiles: "ask",
  onFailure: "continue",
});

/** A copy that can be changed, under a name not yet taken. */
export function copyAction(action: Action, taken: string[]): Action {
  let name = `${action.name} (copy)`;
  for (let n = 2; taken.includes(name); n++) name = `${action.name} (copy ${n})`;
  return { ...structuredClone(action), id: newId(), name, builtIn: undefined };
}

const builtIn = (id: string, name: string, description: string, suffix: string, steps: Step[]): Action => ({
  ...newAction(name),
  id: `built-in-${id}`,
  description,
  steps,
  input: "files",
  output: { to: "beside", prefix: "", suffix },
  builtIn: true,
});

export const BUILT_IN: Action[] = [
  builtIn("send", "Prepare to send", "Remove hidden data, decrease the file size and add protection against changes.", " (to send)", [
    newStep("removeHidden"),
    newStep("optimize"),
    newStep("protect"),
  ]),
  builtIn("archive", "Archive", "Find the text in scanned pages and save as PDF/A.", " (archive)", [newStep("ocr"), newStep("standard", { standard: "PDF/A-2b" })]),
  builtIn("draft", "Stamp as draft", "Add a DRAFT watermark, and add the date and page numbers to the footer.", " (draft)", [
    newStep("watermark"),
    newStep("headerFooter", { footerLeft: "Draft <<date>>", footerRight: "Page <<n>> of <<N>>" }),
  ]),
  builtIn("searchable", "Find text in scans", "Find the text in scanned pages and decrease the file size.", " (searchable)", [newStep("ocr"), newStep("optimize", { scans: true })]),
];

/** What is wrong with an action, in words; null when it can be run. */
export function actionProblem(action: Action): string | null {
  if (!action.name.trim()) return "Type a name for the action.";
  if (!action.steps.length) return "Add at least one step.";
  for (const [i, step] of action.steps.entries()) {
    const kind = stepKind(step.type);
    const wrong = kind?.fields.find((field) => (!field.when || field.when(step.settings)) && !fits(field, step.settings[field.key]));
    const problem = !kind ? `There is no step with the name "${step.type}".` : wrong ? `The value of "${wrong.label}" is incorrect.` : kind.problem?.(step.settings);
    if (problem) return `Step ${i + 1}${kind ? ` (${kind.label})` : ""}: ${problem}`;
  }
  if (action.output.to === "beside" && !action.output.prefix && !action.output.suffix) return "Type a prefix or a suffix. The new file must have a different name.";
  return null;
}

// ---- JSON ------------------------------------------------------------------

const VERSION = 1;

/** Actions as a file to give to someone else. Passwords are never part of an action. */
export function exportActions(actions: Action[]): string {
  const plain = actions.map(({ id: _id, builtIn: _builtIn, ...rest }) => rest);
  return JSON.stringify({ pdfEditorActions: VERSION, actions: plain }, null, 2);
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function fits(field: Field, value: unknown): value is Value {
  switch (field.kind) {
    case "number":
      return typeof value === "number" && value >= field.min && value <= field.max && (!field.whole || Number.isInteger(value));
    case "text":
      return typeof value === "string";
    case "picture":
      return typeof value === "string" && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
    case "check":
      return typeof value === "boolean";
    case "choice":
      return field.options.some((o) => o.value === value);
    case "choices":
      return Array.isArray(value) && value.every((v) => field.options.some((o) => o.value === v));
    case "color":
      return Array.isArray(value) && value.length === 3 && value.every((v) => typeof v === "number" && v >= 0 && v <= 1);
  }
}

function readSettings(kind: StepKind, given: unknown, where: string): Settings {
  if (!isObject(given)) throw new Error(`${where}: the settings are missing.`);
  const settings = defaults(kind);
  for (const [key, value] of Object.entries(given)) {
    const field = kind.fields.find((f) => f.key === key);
    if (!field) throw new Error(`${where}: this version does not know the setting "${key}".`);
    if (!fits(field, value)) throw new Error(`${where}: the value of "${field.label}" is incorrect.`);
    settings[key] = value;
  }
  return settings;
}

const oneOf = <T extends string>(value: unknown, choices: readonly T[], fallback: T, what: string): T => {
  if (value === undefined) return fallback;
  if (choices.includes(value as T)) return value as T;
  throw new Error(`${what} cannot be "${String(value)}".`);
};

function readAction(given: unknown): Action {
  if (!isObject(given) || typeof given.name !== "string" || !given.name.trim()) throw new Error("An action in the file has no name.");
  const name = given.name;
  if (!Array.isArray(given.steps)) throw new Error(`"${name}" has no list of steps.`);
  const steps = given.steps.map((step: unknown, i) => {
    const where = `"${name}", step ${i + 1}`;
    if (!isObject(step) || typeof step.type !== "string") throw new Error(`${where} is not a step.`);
    const kind = stepKind(step.type);
    if (!kind) throw new Error(`${where}: this version does not know the step type "${step.type}".`);
    return { type: kind.type, settings: readSettings(kind, step.settings, `${where} (${kind.label})`) };
  });
  const output = isObject(given.output) ? given.output : {};
  const text = (value: unknown) => (typeof value === "string" ? value.replace(/[\\/:*?"<>|]/g, "") : "");
  return {
    ...newAction(name),
    description: typeof given.description === "string" ? given.description : "",
    steps,
    input: oneOf(given.input, ["open", "files"], "open", `"${name}": the input`),
    output: { to: oneOf(output.to, ["same", "beside", "folder"], "beside", `"${name}": the output location`), prefix: text(output.prefix), suffix: text(output.suffix) },
    protectedFiles: oneOf(given.protectedFiles, ["ask", "skip", "stop"], "ask", `"${name}": the setting for protected files`),
    onFailure: oneOf(given.onFailure, ["continue", "stop"], "continue", `"${name}": the setting for a failed step`),
  };
}

/** Read a file written by exportActions. Refuses the whole file, saying why, when any of it cannot be used. */
export function importActions(json: string): Action[] {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    throw new Error("That file is not an actions file.");
  }
  if (!isObject(data) || !Array.isArray(data.actions) || typeof data.pdfEditorActions !== "number") throw new Error("That file is not an actions file.");
  if (data.pdfEditorActions > VERSION) throw new Error("A newer version of this program wrote that file.");
  if (!data.actions.length) throw new Error("That file contains no actions.");
  return data.actions.map(readAction);
}
