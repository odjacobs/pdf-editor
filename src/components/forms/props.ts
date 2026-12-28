/**
 * The checks and arithmetic of the form dialogs. No React and no drawing, so
 * it can be tested.
 */
import type { FieldProps, FieldProposal, FieldType, FormField } from "../../engine/form-types";
import { parseAddress } from "../edit/LinkDialog";

export const TYPE_NAMES: Record<FieldType, string> = {
  text: "Text field",
  checkbox: "Check box",
  radio: "Radio button",
  combo: "Drop-down list",
  list: "List box",
  button: "Button",
  signature: "Signature field",
};

export interface NamedField {
  name: string;
  type: FieldType;
}

// ---- Names and formulas ----------------------------------------------------

/**
 * Whether a field of type `type`, now called `current`, can be called `name`.
 * An `error` blocks; a `warning` does not. An unchanged name is not checked
 * against the other fields, since the list holds the field itself.
 */
export function checkName(
  name: string,
  type: FieldType,
  current: string,
  fields: NamedField[],
): { error?: string; warning?: string } {
  if (!name.trim()) return { error: "Type a name." };
  if (name.startsWith(".") || name.endsWith(".")) return { error: "A name cannot start or end with a dot." };
  if (name.includes("..")) return { error: "A name cannot have an empty part between dots." };
  if (name === current) return {};
  const same = fields.filter((f) => f.name === name);
  const other = same.find((f) => f.type !== type);
  if (other) return { error: `A ${TYPE_NAMES[other.type].toLowerCase()} already has this name.` };
  if (same.length) {
    return {
      warning:
        type === "radio"
          ? "Other radio buttons have this name. They will form one group."
          : "Another field has this name. The two fields will share one value.",
    };
  }
  return {};
}

const NAME_CHAR = /[\p{L}\p{N}_]/u;

/** A field name as written in a formula. */
export function escapeFieldName(name: string): string {
  const escaped = Array.from(name, (c) => (NAME_CHAR.test(c) ? c : `\\${c}`)).join("");
  // Digits alone would be read as a number.
  return /^\d+$/.test(escaped) ? `\\${escaped}` : escaped;
}

/**
 * Look over a formula in simplified field notation: the field names it uses,
 * and what seems wrong with it (brackets, unknown names, stray characters).
 * It is not a full parser.
 */
export function checkFormula(formula: string, names: string[]): { fields: string[]; problems: string[] } {
  const known = new Set(names);
  const fields: string[] = [];
  const problems: string[] = [];
  const add = (problem: string) => {
    if (!problems.includes(problem)) problems.push(problem);
  };
  const chars = Array.from(formula);
  let depth = 0;
  let i = 0;
  while (i < chars.length) {
    const c = chars[i];
    if (c === "\\" || NAME_CHAR.test(c)) {
      let name = "";
      let raw = "";
      let escaped = false;
      while (i < chars.length && (chars[i] === "\\" || NAME_CHAR.test(chars[i]))) {
        if (chars[i] === "\\") {
          escaped = true;
          if (i + 1 >= chars.length) {
            add("The backslash at the end has no character after it.");
            i++;
            break;
          }
          raw += chars[i++];
        }
        name += chars[i];
        raw += chars[i++];
      }
      // A number, perhaps with a decimal part.
      if (!escaped && /^\d+$/.test(raw)) {
        if (chars[i] === ".") {
          i++;
          while (i < chars.length && /\d/.test(chars[i])) i++;
        }
      } else if (name) {
        if (!fields.includes(name)) fields.push(name);
        if (!known.has(name)) add(`There is no field with the name "${name}".`);
      }
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      if (depth === 0) add('A ")" has no "(" before it.');
      else depth--;
    } else if (c === ".") {
      if (/\d/.test(chars[i + 1] ?? "")) {
        i++;
        while (i < chars.length && /\d/.test(chars[i])) i++;
        continue;
      }
      add('Type a backslash before a "." that is part of a name.');
    } else if (!/[\s+\-*/]/.test(c)) add(`"${c}" is not permitted here. If it is part of a name, type a backslash before it.`);
    i++;
  }
  if (depth > 0) add(depth === 1 ? 'A "(" has no ")" after it.' : `${depth} "(" have no ")" after them.`);
  return { fields, problems };
}

// ---- Properties ------------------------------------------------------------

/** What a new field of the type has, apart from its name and place. */
export function defaultsFor(type: FieldType): Omit<FieldProps, "name" | "bounds"> {
  const common: Omit<FieldProps, "name" | "bounds"> = {
    tooltip: "",
    required: false,
    readOnly: false,
    visibility: "visible",
    rotation: 0,
    borderColor: null,
    borderWidth: 1,
    borderStyle: "solid",
    fillColor: null,
    textFont: "sans",
    textSize: 0,
    textColor: [0, 0, 0],
  };
  switch (type) {
    case "text":
      return {
        ...common,
        align: "left",
        defaultValue: "",
        multiline: false,
        password: false,
        maxLength: 0,
        comb: false,
        scroll: true,
        format: { kind: "none" },
        validation: { kind: "none" },
        calculation: { kind: "none" },
      };
    case "combo":
      return { ...common, defaultValue: "", options: [], editable: false, sort: false, format: { kind: "none" } };
    case "list":
      return { ...common, defaultValue: "", options: [], multiSelect: false, sort: false };
    case "checkbox":
    case "radio":
      return { ...common, checkStyle: type === "radio" ? "circle" : "check", exportValue: "Yes", checkedByDefault: false };
    case "button":
      return { ...common, caption: "", action: { kind: "none" } };
    default:
      return common;
  }
}

/** The field with the usual value in every place it says nothing. */
export function withDefaults(field: FormField): FormField {
  const given = Object.fromEntries(Object.entries(field).filter(([, v]) => v !== undefined));
  return { ...defaultsFor(field.type), ...given } as FormField;
}

function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].every((key) => same(x[key], y[key]));
}

/** The parts of `after` that differ from `before`. */
export function diffProps(before: FieldProps, after: FieldProps): Partial<FieldProps> {
  const a = before as unknown as Record<string, unknown>;
  const b = after as unknown as Record<string, unknown>;
  return Object.fromEntries(Object.keys({ ...a, ...b }).filter((k) => !same(a[k], b[k])).map((k) => [k, b[k]]));
}

export const sortOptions = <T extends { label: string }>(options: T[]): T[] =>
  [...options].sort((a, b) => a.label.localeCompare(b.label));

const numeric = (props: FieldProps) => props.format?.kind === "number" || props.format?.kind === "percent";
export const takesRange = numeric;

/** What is filled in, made consistent, as it is to be applied. */
export function settle(before: FieldProps, draft: FieldProps): FieldProps {
  const out = { ...draft };
  // A range goes when the format that allowed it does.
  if (out.validation?.kind === "range" && !numeric(out) && !same(before.format, out.format)) out.validation = { kind: "none" };
  if (out.comb && !same([before.comb, before.maxLength, before.multiline, before.password], [out.comb, out.maxLength, out.multiline, out.password])) {
    out.comb = !!out.maxLength && !out.multiline && !out.password;
  }
  if (out.action?.kind === "uri" && !same(before.action, out.action)) {
    const parsed = parseAddress(out.action.uri);
    if ("uri" in parsed) out.action = { kind: "uri", uri: parsed.uri };
  }
  if (out.sort && out.options && !same([before.sort, before.options], [out.sort, out.options])) out.options = sortOptions(out.options);
  return out;
}

export type TabId = "general" | "appearance" | "options" | "format" | "validate" | "calculate";

export function tabsFor(type: FieldType): { id: TabId; label: string }[] {
  const tabs: { id: TabId; label: string }[] = [
    { id: "general", label: "General" },
    { id: "appearance", label: "Appearance" },
    { id: "options", label: "Options" },
  ];
  if (type === "text" || type === "combo") tabs.push({ id: "format", label: "Format" });
  if (type === "text") tabs.push({ id: "validate", label: "Validate" }, { id: "calculate", label: "Calculate" });
  return tabs;
}

export type ErrorKey =
  | "name"
  | "exportValue"
  | "borderWidth"
  | "textSize"
  | "maxLength"
  | "options"
  | "action"
  | "format"
  | "validation"
  | "calculation";

export const ERROR_TABS: Record<ErrorKey, TabId> = {
  name: "general",
  exportValue: "general",
  borderWidth: "appearance",
  textSize: "appearance",
  maxLength: "options",
  options: "options",
  action: "options",
  format: "format",
  validation: "validate",
  calculation: "calculate",
};

/**
 * What stops the changes being applied. Only what was changed is judged, so
 * that something odd already in the file does not stop other edits.
 */
export function propErrors(before: FormField, draft: FieldProps, fields: NamedField[]): Partial<Record<ErrorKey, string>> {
  const errors: Partial<Record<ErrorKey, string>> = {};
  const changed = diffProps(before, draft);

  const name = checkName(draft.name, before.type, before.name, fields).error;
  if (name && "name" in changed) errors.name = name;
  if ("exportValue" in changed) {
    if (!draft.exportValue?.trim()) errors.exportValue = "Type an export value.";
    else if (draft.exportValue === "Off") errors.exportValue = '"Off" is the value of a cleared box. Type a different value.';
  }
  if ("borderWidth" in changed && !(draft.borderWidth >= 0 && Number.isFinite(draft.borderWidth))) {
    errors.borderWidth = "Type a width of 0 or more.";
  }
  if ("textSize" in changed && draft.textSize !== 0 && !(draft.textSize >= 2 && draft.textSize <= 144)) {
    errors.textSize = "Type a size from 2 to 144.";
  }
  if ("maxLength" in changed && draft.maxLength !== 0 && !(Number.isInteger(draft.maxLength) && draft.maxLength! > 0)) {
    errors.maxLength = "Type a whole number of 1 or more.";
  }
  if ("options" in changed && draft.options?.some((o) => !o.label.trim())) errors.options = "Each item must have a label.";

  const action = draft.action;
  if ("action" in changed && action) {
    if (action.kind === "uri") {
      const parsed = parseAddress(action.uri);
      if ("error" in parsed) errors.action = parsed.error;
    } else if (action.kind === "page" && !(Number.isInteger(action.page) && action.page >= 0)) {
      errors.action = "Type a page number of 1 or more.";
    }
  }

  const format = draft.format;
  if ("format" in changed && format && (format.kind === "date" || format.kind === "time") && !format.pattern.trim()) {
    errors.format = "Type a pattern.";
  }
  const validation = draft.validation;
  if ("validation" in changed && validation?.kind === "range" && numeric(draft)) {
    const { min, max } = validation;
    if (Number.isNaN(min) || Number.isNaN(max)) errors.validation = "Type numbers, or keep a side empty.";
    else if (min !== null && max !== null && min > max) errors.validation = '"From" must not be larger than "To".';
  }
  const calculation = draft.calculation;
  if ("calculation" in changed && calculation) {
    if (calculation.kind === "simple" && !calculation.fields.length) errors.calculation = "Select one or more fields.";
    if (calculation.kind === "formula" && !calculation.formula.trim()) errors.calculation = "Type a formula.";
  }
  return errors;
}

// ---- Dates and times -------------------------------------------------------

export const DATE_PATTERNS = [
  "m/d",
  "m/d/yy",
  "mm/dd/yy",
  "mm/dd/yyyy",
  "dd/mm/yyyy",
  "dd.mm.yyyy",
  "yyyy-mm-dd",
  "d-mmm-yy",
  "d mmm yyyy",
  "mmm d, yyyy",
  "mmmm d, yyyy",
  "dddd, mmmm d, yyyy",
];
export const TIME_PATTERNS = ["HH:MM", "h:MM tt", "HH:MM:ss", "h:MM:ss tt"];

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** A date as a pattern in Acrobat's letters prints it, for the examples. In English. */
export function formatPattern(date: Date, pattern: string): string {
  const two = (n: number) => String(n).padStart(2, "0");
  const day = date.getDate();
  const month = date.getMonth();
  const hours = date.getHours();
  const half = hours < 12 ? "am" : "pm";
  const parts: Record<string, string> = {
    d: String(day),
    dd: two(day),
    ddd: DAYS[date.getDay()].slice(0, 3),
    dddd: DAYS[date.getDay()],
    m: String(month + 1),
    mm: two(month + 1),
    mmm: MONTHS[month].slice(0, 3),
    mmmm: MONTHS[month],
    yy: two(date.getFullYear() % 100),
    yyyy: String(date.getFullYear()),
    h: String(hours % 12 || 12),
    hh: two(hours % 12 || 12),
    H: String(hours),
    HH: two(hours),
    M: String(date.getMinutes()),
    MM: two(date.getMinutes()),
    s: String(date.getSeconds()),
    ss: two(date.getSeconds()),
    t: half[0],
    tt: half,
  };
  return pattern.replace(
    /\\(.)|d{1,4}|m{1,4}|yyyy|yy|hh?|HH?|MM?|ss?|tt?/g,
    (token, literal: string | undefined) => literal ?? parts[token],
  );
}

// ---- Found fields ----------------------------------------------------------

export type Confidence = "Low" | "Medium" | "High";
export const CONFIDENCES: Confidence[] = ["Low", "Medium", "High"];

export const confidenceLevel = (confidence: number): Confidence =>
  confidence >= 0.8 ? "High" : confidence >= 0.5 ? "Medium" : "Low";

const PLURALS: Record<FieldType, [string, string]> = {
  text: ["text field", "text fields"],
  checkbox: ["check box", "check boxes"],
  radio: ["radio button", "radio buttons"],
  combo: ["drop-down list", "drop-down lists"],
  list: ["list box", "list boxes"],
  button: ["button", "buttons"],
  signature: ["signature", "signatures"],
};

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Such as "14 text fields, 3 check boxes on 2 pages". */
export function summarizeProposals(proposals: { page: number; items: FieldProposal[] }[]): string {
  const items = proposals.flatMap((p) => p.items);
  if (!items.length) return "The program found no places for fields.";
  const counts = (Object.keys(PLURALS) as FieldType[])
    .map((type) => [type, items.filter((i) => i.type === type).length] as const)
    .filter(([, n]) => n)
    .map(([type, n]) => plural(n, ...PLURALS[type]));
  return `${counts.join(", ")} on ${plural(proposals.filter((p) => p.items.length).length, "page")}`;
}
