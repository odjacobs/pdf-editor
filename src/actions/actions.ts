/// Actions themselves: making them, the ones that come with the app, and
/// writing them out as JSON and reading them back.
import { defaults, stepKind } from "./steps";
import type { Action, Field, Settings, Step, StepKind, Value } from "./types";

let made = 0;
export const newId = () => `action-${Date.now().toString(36)}-${(made++).toString(36)}`;

export function newStep(type: string, settings: Settings = {}): Step {
  const kind = stepKind(type);
  if (!kind) throw new Error(`There is no step called "${type}"`);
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
  builtIn("send", "Prepare for sending out", "Take out hidden information, reduce the size and protect against changes.", " (to send)", [
    newStep("removeHidden"),
    newStep("optimize"),
    newStep("protect"),
  ]),
  builtIn("archive", "Archive", "Read the text of scanned pages and save as PDF/A.", " (archive)", [newStep("ocr"), newStep("standard", { standard: "PDF/A-2b" })]),
  builtIn("draft", "Stamp as draft", "A DRAFT watermark, with the date and page numbers in the footer.", " (draft)", [
    newStep("watermark"),
    newStep("headerFooter", { footerLeft: "Draft <<date>>", footerRight: "Page <<n>> of <<N>>" }),
  ]),
  builtIn("searchable", "Make scans searchable", "Read the text of scanned pages and reduce the file size.", " (searchable)", [newStep("ocr"), newStep("optimize")]),
];

/** What is wrong with an action, in words; null when it can be run. */
export function actionProblem(action: Action): string | null {
  if (!action.name.trim()) return "Give the action a name";
  if (!action.steps.length) return "Add at least one step";
  for (const [i, step] of action.steps.entries()) {
    const kind = stepKind(step.type);
    const wrong = kind?.fields.find((field) => (!field.when || field.when(step.settings)) && !fits(field, step.settings[field.key]));
    const problem = !kind ? `There is no step called "${step.type}"` : wrong ? `"${wrong.label}" has a value it cannot take` : kind.problem?.(step.settings);
    if (problem) return `Step ${i + 1}${kind ? ` (${kind.label})` : ""}: ${problem}`;
  }
  if (action.output.to === "beside" && !action.output.prefix && !action.output.suffix) return "Give a prefix or a suffix, so that the new file has a name of its own";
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
  if (!isObject(given)) throw new Error(`${where}: its settings are missing`);
  const settings = defaults(kind);
  for (const [key, value] of Object.entries(given)) {
    const field = kind.fields.find((f) => f.key === key);
    if (!field) throw new Error(`${where}: it has a setting this version does not know, "${key}"`);
    if (!fits(field, value)) throw new Error(`${where}: "${field.label}" has a value it cannot take`);
    settings[key] = value;
  }
  return settings;
}

const oneOf = <T extends string>(value: unknown, choices: readonly T[], fallback: T, what: string): T => {
  if (value === undefined) return fallback;
  if (choices.includes(value as T)) return value as T;
  throw new Error(`${what} cannot be "${String(value)}"`);
};

function readAction(given: unknown): Action {
  if (!isObject(given) || typeof given.name !== "string" || !given.name.trim()) throw new Error("An action in the file has no name");
  const name = given.name;
  if (!Array.isArray(given.steps)) throw new Error(`"${name}" has no list of steps`);
  const steps = given.steps.map((step: unknown, i) => {
    const where = `"${name}", step ${i + 1}`;
    if (!isObject(step) || typeof step.type !== "string") throw new Error(`${where} is not a step`);
    const kind = stepKind(step.type);
    if (!kind) throw new Error(`${where} is of a kind this version does not know: "${step.type}"`);
    return { type: kind.type, settings: readSettings(kind, step.settings, `${where} (${kind.label})`) };
  });
  const output = isObject(given.output) ? given.output : {};
  const text = (value: unknown) => (typeof value === "string" ? value.replace(/[\\/:*?"<>|]/g, "") : "");
  return {
    ...newAction(name),
    description: typeof given.description === "string" ? given.description : "",
    steps,
    input: oneOf(given.input, ["open", "files"], "open", `"${name}": what it runs on`),
    output: { to: oneOf(output.to, ["same", "beside", "folder"], "beside", `"${name}": where results go`), prefix: text(output.prefix), suffix: text(output.suffix) },
    protectedFiles: oneOf(given.protectedFiles, ["ask", "skip", "stop"], "ask", `"${name}": what to do with protected files`),
    onFailure: oneOf(given.onFailure, ["continue", "stop"], "continue", `"${name}": what to do on a failure`),
  };
}

/** Read a file written by exportActions. Refuses the whole file, saying why, when any of it cannot be used. */
export function importActions(json: string): Action[] {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    throw new Error("That file is not an actions file");
  }
  if (!isObject(data) || !Array.isArray(data.actions) || typeof data.pdfEditorActions !== "number") throw new Error("That file is not an actions file");
  if (data.pdfEditorActions > VERSION) throw new Error("That file was written by a newer version of this program");
  if (!data.actions.length) throw new Error("That file holds no actions");
  return data.actions.map(readAction);
}
