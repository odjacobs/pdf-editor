/// The scripts Acrobat puts in form fields, handled without running any of
/// them. Acrobat stores a field's format, validation and calculation as
/// JavaScript in the field's /AA dictionary. The scripts its own dialogs write
/// are a handful of fixed calls (AFNumber_Format(...), AFRange_Validate(...),
/// AFSimple_Calculate(...), ...). This module reads exactly those, by taking
/// the text apart with a small tokenizer, writes them back as Acrobat does, and
/// does itself what they would do. No script text is ever evaluated: anything
/// that is not one of the known calls is kept as { kind: "custom" } and left
/// alone.
///
/// Nothing here touches a document; form-run.ts applies it to one.
import type { FieldCalculation, FieldFormat, FieldValidation, NumberSeparators } from "./form-types";

// ---------------------------------------------------------------------------
// Tokens of the small part of JavaScript that Acrobat's own scripts use
// ---------------------------------------------------------------------------

type Token =
  | { t: "id"; v: string }
  | { t: "num"; v: number; text: string }
  | { t: "str"; v: string }
  | { t: "p"; v: string };

const isDigit = (c: string) => c >= "0" && c <= "9";
const isIdStart = (c: string) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_" || c === "$";
const isSpace = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v" || c === "\xa0" || c === "\u{feff}";
const isHex = (s: string) => s.length > 0 && [...s].every((c) => isDigit(c) || (c >= "a" && c <= "f") || (c >= "A" && c <= "F"));

/** Scripts longer than this are not looked at: none of Acrobat's own come near it. */
const MAX_SCRIPT = 200_000;

/** The tokens of a script, or null when it has anything this tokenizer does not know (comments included). */
function tokenize(text: string): Token[] | null {
  if (text.length > MAX_SCRIPT) return null;
  const out: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (isSpace(c)) {
      i++;
    } else if (isIdStart(c)) {
      let j = i + 1;
      while (j < text.length && (isIdStart(text[j]) || isDigit(text[j]))) j++;
      out.push({ t: "id", v: text.slice(i, j) });
      i = j;
    } else if (isDigit(c) || (c === "." && isDigit(text[i + 1] ?? ""))) {
      let j = i;
      while (j < text.length && isDigit(text[j])) j++;
      if (text[j] === ".") {
        j++;
        while (j < text.length && isDigit(text[j])) j++;
      }
      if (text[j] === "e" || text[j] === "E") {
        let k = j + 1;
        if (text[k] === "+" || text[k] === "-") k++;
        if (!isDigit(text[k] ?? "")) return null;
        while (k < text.length && isDigit(text[k])) k++;
        j = k;
      }
      // 12abc and 0x1f are not numbers this reads.
      if (j < text.length && (isIdStart(text[j]) || text[j] === ".")) return null;
      const raw = text.slice(i, j);
      out.push({ t: "num", v: Number(raw), text: raw });
      i = j;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      let value = "";
      for (;;) {
        if (j >= text.length) return null;
        const ch = text[j];
        if (ch === c) break;
        if (ch === "\n" || ch === "\r") return null;
        if (ch !== "\\") {
          value += ch;
          j++;
          continue;
        }
        const e = text[j + 1];
        if (e === undefined) return null;
        j += 2;
        if (e === "n") value += "\n";
        else if (e === "r") value += "\r";
        else if (e === "t") value += "\t";
        else if (e === "b") value += "\b";
        else if (e === "f") value += "\f";
        else if (e === "v") value += "\v";
        else if (e === "0" && !isDigit(text[j] ?? "")) value += "\0";
        else if (e === "x") {
          const hex = text.slice(j, j + 2);
          if (hex.length !== 2 || !isHex(hex)) return null;
          value += String.fromCharCode(parseInt(hex, 16));
          j += 2;
        } else if (e === "u") {
          if (text[j] === "{") {
            const end = text.indexOf("}", j);
            const hex = end < 0 ? "" : text.slice(j + 1, end);
            if (!isHex(hex) || hex.length > 6 || parseInt(hex, 16) > 0x10ffff) return null;
            value += String.fromCodePoint(parseInt(hex, 16));
            j = end + 1;
          } else {
            const hex = text.slice(j, j + 4);
            if (hex.length !== 4 || !isHex(hex)) return null;
            value += String.fromCharCode(parseInt(hex, 16));
            j += 4;
          }
        } else if (e === "\r") {
          if (text[j] === "\n") j++; // a line continued
        } else if (e === "\n") {
          // a line continued
        } else if (isDigit(e)) return null; // octal: not something Acrobat writes
        else value += e;
      }
      out.push({ t: "str", v: value });
      i = j + 1;
    } else if ("(),;[].=+-*/".includes(c)) {
      // A comment is not part of any script Acrobat writes for these calls.
      if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) return null;
      out.push({ t: "p", v: c });
      i++;
    } else return null;
  }
  return out;
}

type Arg = number | string | boolean | Arg[];

interface Call {
  name: string;
  args: Arg[];
}

/** Reads tokens one after another. */
class Reader {
  at = 0;
  constructor(readonly tokens: Token[]) {}
  peek(): Token | undefined {
    return this.tokens[this.at];
  }
  /** Take the next token when it is this punctuation. */
  punct(v: string): boolean {
    const t = this.tokens[this.at];
    if (t?.t === "p" && t.v === v) {
      this.at++;
      return true;
    }
    return false;
  }
  /** Take the next token when it is this word. */
  word(v: string): boolean {
    const t = this.tokens[this.at];
    if (t?.t === "id" && t.v === v) {
      this.at++;
      return true;
    }
    return false;
  }
  get done(): boolean {
    return this.at >= this.tokens.length;
  }
}

function readArgs(r: Reader, close: string, depth: number): Arg[] | null {
  const args: Arg[] = [];
  if (r.punct(close)) return args;
  for (;;) {
    const arg = readArg(r, depth);
    if (arg === null) return null;
    args.push(arg);
    if (r.punct(close)) return args;
    if (!r.punct(",")) return null;
  }
}

function readArg(r: Reader, depth: number): Arg | null {
  if (depth > 8) return null;
  const negative = r.punct("-");
  if (!negative) r.punct("+");
  const t = r.peek();
  if (!t) return null;
  if (t.t === "num") {
    r.at++;
    return negative ? -t.v : t.v;
  }
  if (negative) return null;
  if (t.t === "str") {
    r.at++;
    return t.v;
  }
  if (r.word("true")) return true;
  if (r.word("false")) return false;
  if (r.word("new")) {
    if (!r.word("Array") || !r.punct("(")) return null;
    return readArgs(r, ")", depth + 1);
  }
  if (r.punct("[")) return readArgs(r, "]", depth + 1);
  return null;
}

/** A script that is one call of a function with plain arguments and nothing else, such as AFNumber_Format(2, 0, 0, 0, "$", true); */
function readCall(script: string): Call | null {
  const tokens = tokenize(script);
  if (!tokens) return null;
  const r = new Reader(tokens);
  while (r.punct(";"));
  const name = r.peek();
  if (name?.t !== "id") return null;
  r.at++;
  if (!r.punct("(")) return null;
  const args = readArgs(r, ")", 0);
  if (!args) return null;
  while (r.punct(";"));
  return r.done ? { name: name.v, args } : null;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

const SEPARATORS: NumberSeparators[] = ["comma-dot", "plain-dot", "dot-comma", "plain-comma", "apostrophe-dot"];
const NEGATIVES = ["minus", "red", "brackets", "red-brackets"] as const;
const SPECIALS = ["zip", "zip4", "phone", "ssn"] as const;
const OPS = ["SUM", "PRD", "AVG", "MIN", "MAX"] as const;
/** What AFTime_Format(n) stands for. */
const TIME_PATTERNS = ["HH:MM", "h:MM tt", "HH:MM:ss", "h:MM:ss tt"];
/** What the older AFDate_Format(n) stands for. */
const DATE_PATTERNS = [
  "m/d", "m/d/yy", "mm/dd/yy", "mm/yy", "d-mmm", "d-mmm-yy", "dd-mmm-yy", "yy-mm-dd", "mmm-yy", "mmmm-yy",
  "mmm d, yyyy", "mmmm d, yyyy", "m/d/yy h:MM tt", "m/d/yy HH:MM",
];

const isIndex = (a: Arg | undefined, below: number): a is number => typeof a === "number" && Number.isInteger(a) && a >= 0 && a < below;
/** Acrobat writes true and false; some other programs write 1 and 0. */
const asBool = (a: Arg | undefined): boolean | null => (typeof a === "boolean" ? a : a === 1 ? true : a === 0 ? false : null);

/** The format that a format script (or, with keystroke set, its keystroke twin) stands for; null when it is not one of Acrobat's. */
function formatOf(script: string, keystroke: boolean): FieldFormat | null {
  const call = readCall(script);
  if (!call) return null;
  const a = call.args;
  const is = (format: string, key: string, least: number, most: number) =>
    call.name === (keystroke ? key : format) && a.length >= least && a.length <= most;
  if (is("AFNumber_Format", "AFNumber_Keystroke", 6, 6)) {
    const first = asBool(a[5]);
    if (!isIndex(a[0], 21) || !isIndex(a[1], 5) || !isIndex(a[2], 4) || typeof a[3] !== "number" || typeof a[4] !== "string" || first === null) return null;
    return { kind: "number", decimals: a[0], separators: SEPARATORS[a[1]], currency: a[4], currencyFirst: first, negative: NEGATIVES[a[2]] };
  }
  // Newer Acrobat adds a third argument (whether the sign goes in front); it is read and not kept.
  if (is("AFPercent_Format", "AFPercent_Keystroke", 2, 3)) {
    if (!isIndex(a[0], 21) || !isIndex(a[1], 5) || (a.length === 3 && asBool(a[2]) !== false)) return null;
    return { kind: "percent", decimals: a[0], separators: SEPARATORS[a[1]] };
  }
  if (is("AFDate_FormatEx", "AFDate_KeystrokeEx", 1, 1)) return typeof a[0] === "string" && a[0] ? { kind: "date", pattern: a[0] } : null;
  if (is("AFDate_Format", "AFDate_Keystroke", 1, 1)) return isIndex(a[0], DATE_PATTERNS.length) ? { kind: "date", pattern: DATE_PATTERNS[a[0]] } : null;
  if (is("AFTime_FormatEx", "AFTime_KeystrokeEx", 1, 1)) return typeof a[0] === "string" && a[0] ? { kind: "time", pattern: a[0] } : null;
  if (is("AFTime_Format", "AFTime_Keystroke", 1, 1)) return isIndex(a[0], TIME_PATTERNS.length) ? { kind: "time", pattern: TIME_PATTERNS[a[0]] } : null;
  if (is("AFSpecial_Format", "AFSpecial_Keystroke", 1, 1)) return isIndex(a[0], SPECIALS.length) ? { kind: "special", what: SPECIALS[a[0]] } : null;
  return null;
}

function validationOf(script: string): FieldValidation | null {
  const call = readCall(script);
  if (!call || call.name !== "AFRange_Validate" || call.args.length !== 4) return null;
  const [hasMin, min, hasMax, max] = call.args;
  const lower = asBool(hasMin);
  const upper = asBool(hasMax);
  if (lower === null || upper === null || typeof min !== "number" || typeof max !== "number") return null;
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  return { kind: "range", min: lower ? min : null, max: upper ? max : null };
}

function calculationOf(script: string): FieldCalculation | null {
  const formula = formulaOf(script);
  if (formula !== null) return { kind: "formula", formula };
  const call = readCall(script);
  if (!call || call.name !== "AFSimple_Calculate" || call.args.length !== 2) return null;
  const [op, names] = call.args;
  if (typeof op !== "string" || !(OPS as readonly string[]).includes(op)) return null;
  let fields: string[];
  // The older form: one string with the names between commas.
  if (typeof names === "string") fields = names.split(",").map((n) => n.trim()).filter((n) => n);
  else if (Array.isArray(names) && names.every((n) => typeof n === "string")) fields = names as string[];
  else return null;
  return { kind: "simple", op: op as (typeof OPS)[number], fields };
}

const present = (s: string | undefined): s is string => s !== undefined && s.trim() !== "";

/**
 * What a field's scripts mean. The four arguments are the JavaScript of the
 * field's /AA entries /K, /F, /V and /C. A script that is not exactly one of
 * those Acrobat's dialogs write comes back as { kind: "custom" } with its text
 * unchanged, and nothing here or in form-run.ts ever runs it.
 *
 * The format goes by the format script; the keystroke script is only looked
 * at when there is no format script (and then a keystroke script that is not
 * Acrobat's makes the format custom, with that script as its text).
 */
export function readScripts(aa: { keystroke?: string; format?: string; validate?: string; calculate?: string }): {
  format: FieldFormat;
  validation: FieldValidation;
  calculation: FieldCalculation;
} {
  const format: FieldFormat = present(aa.format)
    ? (formatOf(aa.format, false) ?? { kind: "custom", script: aa.format })
    : present(aa.keystroke)
      ? (formatOf(aa.keystroke, true) ?? { kind: "custom", script: aa.keystroke })
      : { kind: "none" };
  const validation: FieldValidation = present(aa.validate) ? (validationOf(aa.validate) ?? { kind: "custom", script: aa.validate }) : { kind: "none" };
  const calculation: FieldCalculation = present(aa.calculate) ? (calculationOf(aa.calculate) ?? { kind: "custom", script: aa.calculate }) : { kind: "none" };
  return { format, validation, calculation };
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** A string as JavaScript source in double quotes, in ASCII only, as Acrobat writes it. */
function quote(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const code = s.charCodeAt(i);
    if (c === '"' || c === "\\") out += "\\" + c;
    else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\r";
    else if (c === "\t") out += "\\t";
    else if (code < 0x20 || code > 0x7e) out += "\\" + "u" + code.toString(16).padStart(4, "0");
    else out += c;
  }
  return out + '"';
}

function numberSource(n: number): string {
  if (!Number.isFinite(n)) throw new Error("A limit must be a number");
  return String(n === 0 ? 0 : n);
}

function index<T>(list: readonly T[], value: T, what: string): number {
  const i = list.indexOf(value);
  if (i < 0) throw new Error("Unknown " + what + ": " + String(value));
  return i;
}

function decimalsOf(n: number): number {
  if (!Number.isInteger(n) || n < 0 || n > 20) throw new Error("The number of decimal places must be a whole number from 0 to 20");
  return n;
}

/**
 * The scripts that say this, written as Acrobat writes them so that its own
 * Format, Validate and Calculate tabs show the choice. Each of keystroke,
 * format, validate and calculate (the /AA entries /K, /F, /V and /C) is the
 * script to store, null to remove the entry, or undefined to leave it as it
 * is: a part the spec does not mention is left alone, and a custom format
 * leaves the keystroke script alone, since a custom format does not say what
 * it is.
 *
 * Throws for a formula that cannot be read, for a pattern that is empty and
 * for numbers out of range, so that nothing is written that would not read
 * back the same.
 */
export function writeScripts(spec: { format?: FieldFormat; validation?: FieldValidation; calculation?: FieldCalculation }): {
  keystroke?: string | null;
  format?: string | null;
  validate?: string | null;
  calculate?: string | null;
} {
  const out: { keystroke?: string | null; format?: string | null; validate?: string | null; calculate?: string | null } = {};
  const both = (name: string, keyName: string, args: string) => {
    out.format = name + "(" + args + ");";
    out.keystroke = keyName + "(" + args + ");";
  };
  const f = spec.format;
  if (f) {
    switch (f.kind) {
      case "none":
        out.format = null;
        out.keystroke = null;
        break;
      case "number": {
        const args = [decimalsOf(f.decimals), index(SEPARATORS, f.separators, "separators"), index(NEGATIVES, f.negative, "negative style"), 0, quote(f.currency), String(!!f.currencyFirst)];
        both("AFNumber_Format", "AFNumber_Keystroke", args.join(", "));
        break;
      }
      case "percent":
        both("AFPercent_Format", "AFPercent_Keystroke", decimalsOf(f.decimals) + ", " + index(SEPARATORS, f.separators, "separators"));
        break;
      case "date":
        if (!f.pattern) throw new Error("A date format must have a pattern");
        both("AFDate_FormatEx", "AFDate_KeystrokeEx", quote(f.pattern));
        break;
      case "time": {
        if (!f.pattern) throw new Error("A time format must have a pattern");
        const standard = TIME_PATTERNS.indexOf(f.pattern);
        if (standard >= 0) both("AFTime_Format", "AFTime_Keystroke", String(standard));
        else both("AFTime_FormatEx", "AFTime_KeystrokeEx", quote(f.pattern));
        break;
      }
      case "special":
        both("AFSpecial_Format", "AFSpecial_Keystroke", String(index(SPECIALS, f.what, "special format")));
        break;
      case "custom":
        out.format = f.script;
        break;
    }
  }
  const v = spec.validation;
  if (v) {
    if (v.kind === "none") out.validate = null;
    else if (v.kind === "custom") out.validate = v.script;
    else {
      out.validate =
        "AFRange_Validate(" + [v.min !== null, numberSource(v.min ?? 0), v.max !== null, numberSource(v.max ?? 0)].join(", ") + ");";
    }
  }
  const c = spec.calculation;
  if (c) {
    if (c.kind === "none") out.calculate = null;
    else if (c.kind === "custom") out.calculate = c.script;
    else if (c.kind === "simple") {
      out.calculate = "AFSimple_Calculate(" + quote(OPS[index(OPS, c.op, "operation")]) + ", new Array (" + c.fields.map(quote).join(", ") + "));";
    } else {
      const formula = c.formula.trim();
      if (formula.includes("EVCALC") || formula.includes("*/") || formula.endsWith("*")) throw new Error("The program cannot read the formula");
      out.calculate = "/** BVCALC " + formula + " EVCALC **/\n" + "event.value=" + source(parseFormula(formula));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Numbers as decimal text
// ---------------------------------------------------------------------------
//
// What is typed is rounded and punctuated as the digits it is, not as a
// binary fraction, so that 1.005 to two places is 1.01 and 0.07 as a
// percentage is 7 and not 7.000000000000001.

interface Decimal {
  negative: boolean;
  /** Digits before the point, at least one, without leading zeros. */
  int: string;
  /** Digits after the point. */
  frac: string;
}

/** A number as Acrobat's AFMakeNumber reads one: digits with an optional sign and a point or a comma for the decimals. */
function decimal(text: string): Decimal | null {
  const s = text.trim();
  let i = 0;
  let negative = false;
  if (s[i] === "+" || s[i] === "-") negative = s[i++] === "-";
  let int = "";
  while (i < s.length && isDigit(s[i])) int += s[i++];
  let frac = "";
  if (s[i] === "." || s[i] === ",") {
    i++;
    while (i < s.length && isDigit(s[i])) frac += s[i++];
  }
  if (i !== s.length || (!int && !frac)) return null;
  return { negative, int: int.replace(/^0+(?=\d)/, "") || "0", frac };
}

const isZero = (d: Decimal) => !/[1-9]/.test(d.int + d.frac);

/** Round to so many places, a half going away from zero. */
function round(d: Decimal, places: number): Decimal {
  if (d.frac.length <= places) return { ...d, frac: d.frac.padEnd(places, "0") };
  const digits = (d.int + d.frac.slice(0, places)).split("");
  if (d.frac[places] >= "5") {
    let i = digits.length - 1;
    while (i >= 0 && digits[i] === "9") digits[i--] = "0";
    if (i >= 0) digits[i] = String(Number(digits[i]) + 1);
    else digits.unshift("1");
  }
  const all = digits.join("");
  return { negative: d.negative, int: all.slice(0, all.length - places), frac: places ? all.slice(-places) : "" };
}

/** A hundred times as much. */
function hundredfold(d: Decimal): Decimal {
  const frac = d.frac.padEnd(2, "0");
  return { negative: d.negative, int: (d.int + frac.slice(0, 2)).replace(/^0+(?=\d)/, ""), frac: frac.slice(2) };
}

const PUNCTUATION: Record<NumberSeparators, [thousands: string, point: string]> = {
  "comma-dot": [",", "."],
  "plain-dot": ["", "."],
  "dot-comma": [".", ","],
  "plain-comma": ["", ","],
  "apostrophe-dot": ["'", "."],
};

/** The digits of a number that is not negative, punctuated. */
function punctuate(d: Decimal, separators: NumberSeparators): string {
  const [thousands, point] = PUNCTUATION[separators] ?? PUNCTUATION["comma-dot"];
  let int = "";
  for (let i = 0; i < d.int.length; i++) {
    if (i && thousands && (d.int.length - i) % 3 === 0) int += thousands;
    int += d.int[i];
  }
  return d.frac ? int + point + d.frac : int;
}

/** What Acrobat's AFMakeNumber makes of a field's value: its number, and 0 when it is empty or not a number. A comma may stand for the decimal point. */
export function makeNumber(text: string): number {
  const d = decimal(text);
  return d ? Number((d.negative ? "-" : "") + d.int + "." + (d.frac || "0")) : 0;
}

/** A number as text without an exponent, rounded to 12 significant digits to hide the noise of binary fractions; empty when it is not a finite number. */
function plain(value: number): string {
  if (!Number.isFinite(value)) return "";
  const n = Number(value.toPrecision(12));
  if (n === 0) return "0";
  const s = String(Math.abs(n));
  const e = s.indexOf("e");
  if (e < 0) return (n < 0 ? "-" : "") + s;
  const [int, frac = ""] = s.slice(0, e).split(".");
  const exponent = Number(s.slice(e + 1));
  const digits = int + frac;
  const point = int.length + exponent;
  const text = point <= 0 ? "0." + "0".repeat(-point) + digits : point >= digits.length ? digits + "0".repeat(point - digits.length) : digits.slice(0, point) + "." + digits.slice(point);
  return (n < 0 ? "-" : "") + text;
}

// ---------------------------------------------------------------------------
// Dates and times
// ---------------------------------------------------------------------------

interface Moment {
  year: number;
  /** From 1. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const daysIn = (y: number, m: number) => (m === 2 ? (isLeap(y) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31);

function isMoment(m: Moment): boolean {
  return (
    [m.year, m.month, m.day, m.hour, m.minute, m.second].every(Number.isInteger) &&
    m.year >= 1 && m.year <= 9999 && m.month >= 1 && m.month <= 12 && m.day >= 1 && m.day <= daysIn(m.year, m.month) &&
    m.hour >= 0 && m.hour <= 23 && m.minute >= 0 && m.minute <= 59 && m.second >= 0 && m.second <= 59
  );
}

/** A year typed with two digits: below 50 is this century, as in Acrobat. */
const fullYear = (twoDigits: number) => (twoDigits < 50 ? 2000 + twoDigits : 1900 + twoDigits);

type Part = { lit: string } | { field: string };

const FIELD_LETTERS: Record<string, number[]> = { d: [4, 3, 2, 1], m: [4, 3, 2, 1], y: [4, 2], h: [2, 1], H: [2, 1], M: [2, 1], s: [2, 1], t: [2, 1] };

/** A pattern taken apart: runs of the letters Acrobat's util.printd knows, and text that stands for itself ('quoted', after a backslash, or anything else). */
function patternParts(pattern: string): Part[] {
  const parts: Part[] = [];
  const lit = (s: string) => {
    const last = parts[parts.length - 1];
    if (last && "lit" in last) last.lit += s;
    else parts.push({ lit: s });
  };
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "\\" && i + 1 < pattern.length) {
      lit(pattern[i + 1]);
      i += 2;
    } else if (c === "'") {
      const end = pattern.indexOf("'", i + 1);
      if (end < 0) {
        lit(pattern.slice(i + 1));
        break;
      }
      lit(pattern.slice(i + 1, end));
      i = end + 1;
    } else if (FIELD_LETTERS[c]) {
      let run = 1;
      while (pattern[i + run] === c) run++;
      const take = FIELD_LETTERS[c].find((n) => n <= run);
      if (take) parts.push({ field: c.repeat(take) });
      else lit(c);
      i += take ?? 1;
    } else {
      lit(c);
      i++;
    }
  }
  return parts;
}

const two = (n: number) => String(n).padStart(2, "0");

/** A moment in a pattern, as Acrobat's util.printd shows it. */
function show(parts: Part[], m: Moment): string {
  // Date.UTC takes years below 100 for 1900 and on; setUTCFullYear does not.
  const date = new Date(Date.UTC(2000, 0, 1));
  date.setUTCFullYear(m.year, m.month - 1, m.day);
  const day = date.getUTCDay();
  const hour12 = m.hour % 12 || 12;
  return parts
    .map((p) => {
      if ("lit" in p) return p.lit;
      switch (p.field) {
        case "d": return String(m.day);
        case "dd": return two(m.day);
        case "ddd": return DAYS[day].slice(0, 3);
        case "dddd": return DAYS[day];
        case "m": return String(m.month);
        case "mm": return two(m.month);
        case "mmm": return MONTHS[m.month - 1].slice(0, 3);
        case "mmmm": return MONTHS[m.month - 1];
        case "yy": return two(m.year % 100);
        case "yyyy": return String(m.year).padStart(4, "0");
        case "h": return String(hour12);
        case "hh": return two(hour12);
        case "H": return String(m.hour);
        case "HH": return two(m.hour);
        case "M": return String(m.minute);
        case "MM": return two(m.minute);
        case "s": return String(m.second);
        case "ss": return two(m.second);
        case "t": return m.hour < 12 ? "a" : "p";
        default: return m.hour < 12 ? "am" : "pm";
      }
    })
    .join("");
}

const isLetter = (c: string) => /\p{L}/u.test(c);

function monthNamed(word: string): number {
  const w = word.toLowerCase().replace(/\.$/, "");
  if (w.length < 3) return 0;
  // "sept" is common though it is not the start that three letters give.
  return MONTHS.findIndex((m) => m.toLowerCase().startsWith(w) || (w === "sept" && m === "September")) + 1;
}

const isDayName = (word: string) => word.length >= 3 && DAYS.some((d) => d.toLowerCase().startsWith(word.toLowerCase().replace(/\.$/, "")));

/** Put the time of day together from a clock reading and an am or pm. */
function clock(hour: number, half: "a" | "p" | ""): number {
  if (!half || hour > 12) return hour;
  return (hour % 12) + (half === "p" ? 12 : 0);
}

/** Read text that is written in the pattern itself; null when it is not. */
function readInPattern(parts: Part[], text: string): Moment | null {
  const m: Moment = { year: 2000, month: 1, day: 1, hour: 0, minute: 0, second: 0 };
  let half: "a" | "p" | "" = "";
  let twelve = false;
  let i = 0;
  const skip = () => {
    while (i < text.length && isSpace(text[i])) i++;
  };
  const digits = (least: number, most: number): number | null => {
    let j = i;
    while (j < text.length && j - i < most && isDigit(text[j])) j++;
    if (j - i < least) return null;
    const n = Number(text.slice(i, j));
    i = j;
    return n;
  };
  for (let k = 0; k < parts.length; k++) {
    const p = parts[k];
    if ("lit" in p) {
      for (const c of p.lit) {
        skip();
        if (isSpace(c)) continue;
        if (text[i] !== c) return null;
        i++;
      }
      continue;
    }
    skip();
    const next = parts[k + 1];
    // Two numbers with nothing between them can only be told apart by their widths.
    const tight = next !== undefined && "field" in next && !["mmm", "mmmm", "ddd", "dddd", "t", "tt"].includes(next.field);
    const f = p.field;
    if (f === "mmm" || f === "mmmm" || f === "ddd" || f === "dddd") {
      let j = i;
      while (j < text.length && isLetter(text[j])) j++;
      const word = text.slice(i, j);
      if (f[0] === "m") {
        m.month = monthNamed(word);
        if (!m.month) return null;
      } else if (!isDayName(word)) return null;
      i = j;
      if (text[i] === ".") i++;
    } else if (f === "t" || f === "tt") {
      const c = (text[i] ?? "").toLowerCase();
      if (c !== "a" && c !== "p") return null;
      half = c;
      i++;
      if ((text[i] ?? "").toLowerCase() === "m") i++;
      else if (text[i] === "." && (text[i + 1] ?? "").toLowerCase() === "m") i += text[i + 2] === "." ? 3 : 2;
    } else if (f === "yyyy" || f === "yy") {
      const start = i;
      const n = tight ? digits(f.length, f.length) : digits(2, 4);
      if (n === null) return null;
      const width = i - start;
      if (width === 3 || isDigit(text[i] ?? "")) return null;
      m.year = width === 2 ? fullYear(n) : n;
    } else {
      const n = tight ? digits(f.length === 2 ? 2 : 1, 2) : digits(1, 2);
      if (n === null || (!tight && isDigit(text[i] ?? ""))) return null;
      if (f[0] === "d") m.day = n;
      else if (f[0] === "m") m.month = n;
      else if (f[0] === "h") {
        m.hour = n;
        twelve = true;
      } else if (f[0] === "H") m.hour = n;
      else if (f[0] === "M") m.minute = n;
      else m.second = n;
    }
  }
  skip();
  if (i !== text.length) return null;
  if (twelve && half) {
    if (m.hour > 12) return null;
    m.hour = clock(m.hour, half);
  }
  return isMoment(m) ? m : null;
}

/** Which of day, month and year come first in a pattern; month, day, year when it does not say. */
function dateOrder(parts: Part[]): { order: string; dayFirst: boolean; has: Set<string> } {
  let seen = "";
  for (const p of parts) if ("field" in p && "dmy".includes(p.field[0]) && !seen.includes(p.field[0])) seen += p.field[0];
  const dayFirst = seen.includes("d") && seen.includes("m") && seen.indexOf("d") < seen.indexOf("m");
  const yearFirst = seen.length === 3 && seen[0] === "y";
  const pair = dayFirst ? "dm" : "md";
  return { order: yearFirst ? "y" + pair : pair + "y", dayFirst, has: new Set(seen) };
}

const TIME = /(\d{1,2})\s*[:.h]\s*(\d{2})(?:\s*[:.]\s*(\d{2}))?\s*(a\.?m?\.?|p\.?m?\.?)?(?![\p{L}\d])/iu;
const HOUR_ONLY = /(?<![\p{L}\d])(\d{1,2})\s*(a\.?m\.?|p\.?m\.?)(?![\p{L}\d])/iu;

/**
 * Read a date or a time typed some common way: 2026-12-23, 23/12/2026 or
 * 12/23/2026 (the pattern's own order of day and month deciding, and the
 * other order tried when that gives no date), 23 Dec 2026, December 23, 2026,
 * with or without a time such as 14:30, 2:30 pm or 14:30:05. Parts the
 * pattern does not show may be left out.
 */
function readFreely(parts: Part[], text: string, time: boolean): Moment | null {
  const { order, dayFirst, has } = dateOrder(parts);
  const m: Moment = { year: 2000, month: 1, day: 1, hour: 0, minute: 0, second: 0 };
  let rest = text.trim();
  let hasTime = false;

  // Only a colon marks a time when a date may follow: 23.12.2026 is a date.
  const found = /\d\s*:\s*\d/.test(rest) || (time && !/[/-]/.test(rest)) ? TIME.exec(rest) : null;
  const hourOnly = found ? null : HOUR_ONLY.exec(rest);
  if (found) {
    const half = (found[4] ?? "").toLowerCase()[0] as "a" | "p" | undefined;
    m.hour = Number(found[1]);
    if (half && m.hour > 12) return null;
    m.hour = clock(m.hour, half ?? "");
    m.minute = Number(found[2]);
    m.second = Number(found[3] ?? 0);
    rest = rest.slice(0, found.index) + " " + rest.slice(found.index + found[0].length);
    hasTime = true;
  } else if (hourOnly) {
    m.hour = Number(hourOnly[1]);
    if (m.hour > 12) return null;
    m.hour = clock(m.hour, hourOnly[2].toLowerCase()[0] as "a" | "p");
    rest = rest.slice(0, hourOnly.index) + " " + rest.slice(hourOnly.index + hourOnly[0].length);
    hasTime = true;
  }
  // The T of 2026-12-23T14:30, and a Z after the time.
  if (hasTime) rest = rest.replace(/\sZ\s*$/i, "").replace(/(\d)T\s*$/i, "$1").trim();

  const words = rest.split(/[\s/\-.,]+/).filter((w) => w && !(isLetter(w[0]) && isDayName(w)));
  if (!words.length) return hasTime && isMoment(m) ? m : null;
  if (time && !hasTime) {
    // A time field takes a bare hour, or 1430.
    if (words.length !== 1 || !/^\d{1,4}$/.test(words[0])) return null;
    const w = words[0];
    m.hour = Number(w.length <= 2 ? w : w.slice(0, -2));
    m.minute = w.length <= 2 ? 0 : Number(w.slice(-2));
    return isMoment(m) ? m : null;
  }

  const numeric = words.every((w) => /^\d+$/.test(w));
  const year = (w: string): number | null => (w.length === 4 ? Number(w) : w.length <= 2 ? fullYear(Number(w)) : null);
  const settle = (y: number | null, month: number, day: number): Moment | null => {
    if (y === null) return null;
    const got = { ...m, year: y, month, day };
    return isMoment(got) ? got : null;
  };

  if (numeric && words.length === 1 && words[0].length === 8) {
    const w = words[0];
    return settle(Number(w.slice(0, 4)), Number(w.slice(4, 6)), Number(w.slice(6)));
  }
  if (numeric && words.length === 3) {
    const n = words.map(Number);
    if (words[0].length === 4) return words[1].length <= 2 && words[2].length <= 2 ? settle(n[0], n[1], n[2]) : null;
    if (words[0].length > 2 || words[1].length > 2) return null;
    // A year of four digits at the end is the year whatever the pattern's order.
    // Failing that the pattern's order; and when that starts with the year and gives no date, the year at the end after all.
    const yearLast = dayFirst ? "dmy" : "mdy";
    for (const tried of words[2].length === 4 ? [yearLast] : [order, yearLast]) {
      const at = (c: string) => tried.indexOf(c);
      const y = year(words[at("y")]);
      const got = settle(y, n[at("m")], n[at("d")]) ?? settle(y, n[at("d")], n[at("m")]);
      if (got) return got;
    }
    return null;
  }
  if (numeric && words.length === 2) {
    const n = words.map(Number);
    if (!has.has("y") && has.has("d")) {
      return settle(m.year, n[dayFirst ? 1 : 0], n[dayFirst ? 0 : 1]) ?? settle(m.year, n[dayFirst ? 0 : 1], n[dayFirst ? 1 : 0]);
    }
    if (!has.has("d") && has.has("y")) return words[0].length === 4 ? settle(n[0], n[1], 1) : settle(year(words[1]), n[0], 1);
    return null;
  }
  // A month by name, with a day, a year or both.
  const named = words.filter((w) => isLetter(w[0]));
  const others = words.filter((w) => !isLetter(w[0]));
  if (named.length !== 1 || !others.every((w) => /^\d+$/.test(w))) return null;
  const month = monthNamed(named[0]);
  if (!month) return null;
  if (others.length === 2) {
    if (others[0].length === 4) return others[1].length <= 2 ? settle(Number(others[0]), month, Number(others[1])) : null;
    return others[0].length <= 2 ? settle(year(others[1]), month, Number(others[0])) : null;
  }
  if (others.length === 1) {
    if (!has.has("d") && has.has("y")) return settle(year(others[0]), month, 1);
    if (!has.has("y") && has.has("d")) return others[0].length <= 2 ? settle(m.year, month, Number(others[0])) : null;
    if (others[0].length === 4) return settle(Number(others[0]), month, 1);
  }
  return null;
}

/** Read a date or time typed for a pattern, or in some common way; null when it is neither. */
export function readMoment(pattern: string, text: string, time: boolean): Moment | null {
  if (text.length > 200) return null;
  const parts = patternParts(pattern);
  return readInPattern(parts, text) ?? readFreely(parts, text, time);
}

const SAMPLE: Moment = { year: 2026, month: 12, day: 23, hour: 14, minute: 30, second: 0 };

// ---------------------------------------------------------------------------
// Showing and checking a value
// ---------------------------------------------------------------------------

const SPECIAL_DIGITS = { zip: [5], zip4: [9], phone: [7, 10], ssn: [9] };

function special(what: keyof typeof SPECIAL_DIGITS, value: string): string | null {
  if (!/^[\d\s().+-]*$/.test(value)) return null;
  const d = value.replace(/\D/g, "");
  if (!SPECIAL_DIGITS[what]?.includes(d.length)) return null;
  if (what === "zip") return d;
  if (what === "zip4") return d.slice(0, 5) + "-" + d.slice(5);
  if (what === "ssn") return d.slice(0, 3) + "-" + d.slice(3, 5) + "-" + d.slice(5);
  return d.length === 7 ? d.slice(0, 3) + "-" + d.slice(3) : "(" + d.slice(0, 3) + ") " + d.slice(3, 6) + "-" + d.slice(6);
}

/**
 * What a field with this format shows for a value. The value itself stays as
 * typed. "red" is set for a negative number in a format that shows those in
 * red. An empty value shows empty. A number field shows nothing for a value
 * that is not a number, as Acrobat does; a date, time or special field shows
 * a value it cannot read as it was typed.
 */
export function formatValue(format: FieldFormat, value: string): { text: string; red?: boolean } {
  if (value.trim() === "") return { text: format.kind === "none" || format.kind === "custom" ? value : "" };
  switch (format.kind) {
    case "number": {
      const d = decimal(value);
      if (!d) return { text: "" };
      const rounded = round(d, format.decimals);
      const negative = d.negative && !isZero(rounded);
      const digits = punctuate(rounded, format.separators);
      const money = format.currencyFirst ? format.currency + digits : digits + format.currency;
      if (!negative) return { text: money };
      const brackets = format.negative === "brackets" || format.negative === "red-brackets";
      const red = format.negative === "red" || format.negative === "red-brackets";
      const text = brackets ? "(" + money + ")" : format.negative === "minus" ? "-" + money : money;
      return red ? { text, red: true } : { text };
    }
    case "percent": {
      const d = decimal(value);
      if (!d) return { text: "" };
      const rounded = round(hundredfold(d), format.decimals);
      return { text: (d.negative && !isZero(rounded) ? "-" : "") + punctuate(rounded, format.separators) + "%" };
    }
    case "date":
    case "time": {
      const m = readMoment(format.pattern, value, format.kind === "time");
      return { text: m ? show(patternParts(format.pattern), m) : value };
    }
    case "special":
      return { text: special(format.what, value) ?? value };
    default:
      return { text: value };
  }
}

/**
 * Whether a field with this format and validation takes a value: null when
 * it does, otherwise what is wrong, in words for the user. An empty value is
 * always taken. Custom scripts are not run, so they reject nothing here.
 */
export function checkValue(format: FieldFormat, validation: FieldValidation, value: string): string | null {
  if (value.trim() === "") return null;
  switch (format.kind) {
    case "number":
    case "percent":
      if (!decimal(value)) return "Type a number, for example 1234.56.";
      break;
    case "date":
      if (!readMoment(format.pattern, value, false)) {
        return "The field cannot read this date. Type it like " + show(patternParts(format.pattern), SAMPLE) + ".";
      }
      break;
    case "time":
      if (!readMoment(format.pattern, value, true)) {
        return "The field cannot read this time. Type it like " + show(patternParts(format.pattern), SAMPLE) + ".";
      }
      break;
    case "special":
      if (special(format.what, value) === null) {
        return {
          zip: "A ZIP code has 5 digits, like 12345.",
          zip4: "A ZIP+4 code has 9 digits, like 12345-6789.",
          phone: "A phone number has 7 or 10 digits, like (555) 123-4567.",
          ssn: "A social security number has 9 digits, like 123-45-6789.",
        }[format.what];
      }
      break;
  }
  if (validation.kind === "range") {
    const d = decimal(value);
    if (!d) return "The value must be a number.";
    const n = makeNumber(value);
    const { min, max } = validation;
    if ((min !== null && n < min) || (max !== null && n > max)) {
      if (min !== null && max !== null) return "The value must be between " + plain(min) + " and " + plain(max) + ".";
      return min !== null ? "The value must be " + plain(min) + " or more." : "The value must be " + plain(max!) + " or less.";
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Formulas: Acrobat's simplified field notation
// ---------------------------------------------------------------------------

/** A formula taken apart. Brackets are kept so that it can be written out as it was typed. */
export type Formula =
  | { type: "number"; text: string }
  | { type: "field"; name: string }
  | { type: "negate"; of: Formula }
  | { type: "binary"; op: "+" | "-" | "*" | "/"; left: Formula; right: Formula }
  | { type: "brackets"; of: Formula };

const MAX_DEPTH = 100;
const isNameChar = (c: string) => (isIdStart(c) && c !== "$") || isDigit(c) || c === ".";

type FormulaToken = { op: string } | { number: string } | { name: string };

/**
 * A field's name as it has to be written in a formula: a backslash before
 * every character other than letters, digits and _ (dots too, as Acrobat
 * does; parseFormula reads a dot either way), and before a name that would
 * otherwise read as a number.
 */
export function fieldReference(name: string): string {
  let out = "";
  for (const c of name) out += isNameChar(c) && c !== "." ? c : "\\" + c;
  return /^\d+$/.test(out) ? "\\" + out : out;
}

/**
 * Take a formula in simplified field notation apart: + - * / with the usual
 * precedence, a minus in front, brackets, decimal numbers, and field names
 * made of letters, digits, _ and . with any other character written after a
 * backslash. A run of digits with at most one point is a number; anything
 * else made of those characters is a name, so 2x and 1.2.3 are names.
 * Throws an Error in plain words for text that is not a formula.
 */
export function parseFormula(text: string): Formula {
  if (text.length > 20_000) throw new Error("The formula is too long.");
  const tokens: FormulaToken[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (isSpace(c)) i++;
    else if ("+-*/()".includes(c)) {
      tokens.push({ op: c });
      i++;
    } else if (isNameChar(c) || c === "\\") {
      let name = "";
      let escaped = false;
      while (i < text.length) {
        if (text[i] === "\\") {
          if (i + 1 >= text.length) throw new Error("The formula ends with a backslash.");
          name += text[i + 1];
          escaped = true;
          i += 2;
        } else if (isNameChar(text[i])) name += text[i++];
        else break;
      }
      if (!escaped && /^(\d+\.?\d*|\.\d+)$/.test(name)) tokens.push({ number: name });
      else if (!escaped && /^\.+$/.test(name)) throw new Error("The formula has a period that is not part of a number or a name.");
      else tokens.push({ name });
    } else throw new Error("The formula cannot contain this character: " + c + ". If it is part of a field name, type a backslash before it.");
  }

  let at = 0;
  const isOp = (v: string) => {
    const t = tokens[at];
    return t !== undefined && "op" in t && t.op === v;
  };
  const sum = (depth: number): Formula => {
    let left = product(depth);
    while (isOp("+") || isOp("-")) {
      const op = (tokens[at++] as { op: "+" | "-" }).op;
      left = { type: "binary", op, left, right: product(depth) };
    }
    return left;
  };
  const product = (depth: number): Formula => {
    let left = unary(depth);
    while (isOp("*") || isOp("/")) {
      const op = (tokens[at++] as { op: "*" | "/" }).op;
      left = { type: "binary", op, left, right: unary(depth) };
    }
    return left;
  };
  const unary = (depth: number): Formula => {
    if (depth > MAX_DEPTH) throw new Error("The formula has too many levels of brackets.");
    if (isOp("-")) {
      at++;
      return { type: "negate", of: unary(depth + 1) };
    }
    if (isOp("(")) {
      at++;
      const of = sum(depth + 1);
      if (!isOp(")")) throw new Error("The formula has a bracket that is not closed.");
      at++;
      return { type: "brackets", of };
    }
    const t = tokens[at];
    if (t === undefined) throw new Error(tokens.length ? "The formula is not complete. A number or a field name must come next." : "The formula is empty.");
    at++;
    if ("number" in t) return { type: "number", text: t.number };
    if ("name" in t) return { type: "field", name: t.name };
    throw new Error("The formula has " + t.op + " in a position where a number or a field name must be.");
  };
  const out = sum(0);
  if (at < tokens.length) {
    const t = tokens[at];
    throw new Error("op" in t && t.op === ")" ? "The formula has one closing bracket too many." : "The formula has no + - * or / between two of its parts.");
  }
  return out;
}

/** The JavaScript Acrobat generates for a formula. */
function source(f: Formula): string {
  switch (f.type) {
    case "number":
      // 5. and .5 are numbers in JavaScript too, but 5..x would not be; keep them plain.
      return f.text;
    case "field":
      return "AFMakeNumber(getField(" + quote(f.name) + ").value)";
    case "brackets":
      return "(" + source(f.of) + ")";
    case "negate": {
      const of = source(f.of);
      // Two minus signs together would read as a decrement.
      return of.startsWith("-") ? "- " + of : "-" + of;
    }
    case "binary": {
      const right = source(f.right);
      return source(f.left) + f.op + (f.op === "-" && right.startsWith("-") ? " " : "") + right;
    }
  }
}

/** The formula that generated JavaScript (event.value=...) stands for; null when it is anything else. */
function readSource(code: string): Formula | null {
  const tokens = tokenize(code);
  if (!tokens) return null;
  const r = new Reader(tokens);
  if (r.word("this") && !r.punct(".")) return null;
  if (!r.word("event") || !r.punct(".") || !r.word("value") || !r.punct("=")) return null;
  const sum = (depth: number): Formula | null => {
    let left = product(depth);
    while (left) {
      const op = r.punct("+") ? "+" : r.punct("-") ? "-" : null;
      if (!op) break;
      const right = product(depth);
      if (!right) return null;
      left = { type: "binary", op, left, right };
    }
    return left;
  };
  const product = (depth: number): Formula | null => {
    let left = unary(depth);
    while (left) {
      const op = r.punct("*") ? "*" : r.punct("/") ? "/" : null;
      if (!op) break;
      const right = unary(depth);
      if (!right) return null;
      left = { type: "binary", op, left, right };
    }
    return left;
  };
  const unary = (depth: number): Formula | null => {
    if (depth > MAX_DEPTH) return null;
    if (r.punct("-")) {
      const of = unary(depth + 1);
      return of && { type: "negate", of };
    }
    if (r.punct("(")) {
      const of = sum(depth + 1);
      return of && r.punct(")") ? { type: "brackets", of } : null;
    }
    const t = r.peek();
    if (t?.t === "num") {
      r.at++;
      return { type: "number", text: t.text };
    }
    if (!r.word("AFMakeNumber") || !r.punct("(")) return null;
    if (r.word("this") && !r.punct(".")) return null;
    if (!r.word("getField") || !r.punct("(")) return null;
    const name = r.peek();
    if (name?.t !== "str") return null;
    r.at++;
    if (!r.punct(")") || !r.punct(".") || !r.word("value") || !r.punct(")")) return null;
    return { type: "field", name: name.v };
  };
  const out = sum(0);
  while (r.punct(";"));
  return out && r.done ? out : null;
}

/** Whether two formulas work out the same thing in the same order; brackets that change nothing are looked through. */
function sameFormula(a: Formula, b: Formula): boolean {
  while (a.type === "brackets") a = a.of;
  while (b.type === "brackets") b = b.of;
  if (a.type === "number" && b.type === "number") return Number(a.text) === Number(b.text);
  if (a.type === "field" && b.type === "field") return a.name === b.name;
  if (a.type === "negate" && b.type === "negate") return sameFormula(a.of, b.of);
  if (a.type === "binary" && b.type === "binary") return a.op === b.op && sameFormula(a.left, b.left) && sameFormula(a.right, b.right);
  return false;
}

/**
 * The formula of a script Acrobat wrote for simplified field notation: the
 * text between BVCALC and EVCALC in the comment it starts with. The code
 * after the comment is what Acrobat runs, so the formula only counts when
 * that code is what the formula generates (compared as formulas, so spacing
 * does not matter); otherwise the script is custom.
 */
function formulaOf(script: string): string | null {
  const s = script.trimStart();
  if (!s.startsWith("/**")) return null;
  const close = s.indexOf("*/");
  if (close < 0) return null;
  // Acrobat closes the comment with **/; the first of those stars is still inside the comment here.
  const comment = s.slice(3, close).replace(/\*$/, "").trim();
  if (!comment.startsWith("BVCALC") || !comment.endsWith("EVCALC") || comment.length < 14) return null;
  if (!isSpace(comment[6]) || !isSpace(comment[comment.length - 7])) return null;
  const formula = comment.slice(6, -6).trim();
  let parsed: Formula;
  try {
    parsed = parseFormula(formula);
  } catch {
    return null;
  }
  const code = readSource(s.slice(close + 2));
  return code && sameFormula(parsed, code) ? formula : null;
}

function names(f: Formula, out: string[]): string[] {
  if (f.type === "field") {
    if (!out.includes(f.name)) out.push(f.name);
  } else if (f.type === "binary") {
    names(f.left, out);
    names(f.right, out);
  } else if (f.type !== "number") names(f.of, out);
  return out;
}

/** The fields a calculation reads, each once, in the order they first appear. None for a custom script (it is not read) and for a formula that cannot be read. */
export function fieldsUsed(calculation: FieldCalculation): string[] {
  if (calculation.kind === "simple") return [...new Set(calculation.fields)];
  if (calculation.kind !== "formula") return [];
  try {
    return names(parseFormula(calculation.formula), []);
  } catch {
    return [];
  }
}

function work(f: Formula, valueOf: (name: string) => string): number {
  switch (f.type) {
    case "number":
      return Number(f.text);
    case "field":
      return makeNumber(valueOf(f.name));
    case "brackets":
      return work(f.of, valueOf);
    case "negate":
      return -work(f.of, valueOf);
    case "binary": {
      const a = work(f.left, valueOf);
      const b = work(f.right, valueOf);
      if (f.op === "+") return a + b;
      if (f.op === "-") return a - b;
      if (f.op === "*") return a * b;
      return b === 0 ? NaN : a / b;
    }
  }
}

/**
 * Work a calculation out. valueOf gives a field's value as text; empty
 * and non-numeric values count as 0, as with Acrobat's AFMakeNumber. The
 * result is text without an exponent, rounded to 12 significant digits; it
 * is empty when something is divided by zero or the result is not a finite
 * number. Null for no calculation, for a custom script (never run) and for a
 * formula that cannot be read: the field then keeps the value it has.
 *
 * SUM, PRD, MIN and MAX of no fields are 0, 1, 0 and 0, and AVG divides by
 * the number of fields listed, empty ones included, as Acrobat does.
 */
export function evaluate(calculation: FieldCalculation, valueOf: (fieldName: string) => string): string | null {
  if (calculation.kind === "simple") {
    const values = calculation.fields.map((name) => makeNumber(valueOf(name)));
    const sum = () => values.reduce((a, b) => a + b, 0);
    switch (calculation.op) {
      case "SUM":
        return plain(sum());
      case "PRD":
        return plain(values.reduce((a, b) => a * b, 1));
      case "AVG":
        return plain(values.length ? sum() / values.length : 0);
      case "MIN":
        return plain(values.length ? values.reduce((a, b) => Math.min(a, b)) : 0);
      case "MAX":
        return plain(values.length ? values.reduce((a, b) => Math.max(a, b)) : 0);
      default:
        return null;
    }
  }
  if (calculation.kind !== "formula") return null;
  let formula: Formula;
  try {
    formula = parseFormula(calculation.formula);
  } catch {
    return null;
  }
  return plain(work(formula, valueOf));
}

// ---------------------------------------------------------------------------
// The order of calculation
// ---------------------------------------------------------------------------

/**
 * The order in which to work calculated fields out after a change: the
 * document's /CO list (co) as it stands, each calculated field once.
 *
 * This is Acrobat's rule and is kept on purpose rather than sorting by what
 * depends on what: Acrobat runs /CO from first to last once after every
 * change, so a file works out here to the same values as there. Two things
 * follow. A calculated field that is not in /CO is not worked out at all
 * (whoever gives a field a calculation must add it to /CO). And when /CO
 * lists a field before one it depends on, it gets the value from before the
 * change and only catches up at the next one; the order is then wrong in the
 * file, and putting it right is done by rewriting /CO, not here.
 */
export function order(calculated: { name: string; uses: string[] }[], co: string[]): string[] {
  const known = new Set(calculated.map((c) => c.name));
  return [...new Set(co)].filter((name) => known.has(name));
}

/**
 * Calculated fields that depend on themselves, directly or through others:
 * each group of names that go round in a circle, in the order given. Such
 * fields never settle (every change moves them on a step), so the user
 * should be warned.
 */
export function cycles(calculated: { name: string; uses: string[] }[]): string[][] {
  const uses = new Map<string, string[]>();
  for (const c of calculated) uses.set(c.name, [...(uses.get(c.name) ?? []), ...c.uses]);
  // Tarjan's strongly connected components, without recursion.
  const indexOf = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const found: string[][] = [];
  let next = 0;
  for (const start of uses.keys()) {
    if (indexOf.has(start)) continue;
    const todo: { name: string; edge: number; entered: boolean }[] = [{ name: start, edge: 0, entered: false }];
    while (todo.length) {
      const frame = todo[todo.length - 1];
      const { name } = frame;
      if (!frame.entered) {
        frame.entered = true;
        indexOf.set(name, next);
        low.set(name, next++);
        stack.push(name);
        onStack.add(name);
      }
      const edges = uses.get(name)!;
      if (frame.edge < edges.length) {
        const to = edges[frame.edge++];
        if (!uses.has(to)) continue;
        if (!indexOf.has(to)) todo.push({ name: to, edge: 0, entered: false });
        else if (onStack.has(to)) low.set(name, Math.min(low.get(name)!, indexOf.get(to)!));
        continue;
      }
      todo.pop();
      const parent = todo[todo.length - 1];
      if (parent) low.set(parent.name, Math.min(low.get(parent.name)!, low.get(name)!));
      if (low.get(name) === indexOf.get(name)) {
        const group: string[] = [];
        for (;;) {
          const member = stack.pop()!;
          onStack.delete(member);
          group.push(member);
          if (member === name) break;
        }
        if (group.length > 1 || edges.includes(name)) found.push(group);
      }
    }
  }
  const place = new Map([...uses.keys()].map((name, i) => [name, i]));
  for (const group of found) group.sort((a, b) => place.get(a)! - place.get(b)!);
  return found.sort((a, b) => place.get(a[0])! - place.get(b[0])!);
}

// ---------------------------------------------------------------------------
// While it is typed
// ---------------------------------------------------------------------------

/**
 * Whether text part-way typed may stand, as Acrobat's own keystroke scripts
 * judge each character (event.willCommit false). `value` is the field's text
 * as it would be with the change made. A number or a percentage takes a sign,
 * digits and one decimal mark; a time takes digits, colons and am or pm; the
 * special formats take digits and their separators, no more of them than the
 * format holds. A date is judged only once it is committed, as in Acrobat.
 */
export function keystrokeAllowed(format: FieldFormat, value: string): boolean {
  if (value === "") return true;
  switch (format.kind) {
    case "number":
    case "percent":
      // Acrobat takes either mark in the styles that write a comma (and in the apostrophe style).
      return (SEPARATORS.indexOf(format.separators) > 1 ? /^[+-]?\d*[.,]?\d*$/ : /^[+-]?\d*\.?\d*$/).test(value);
    case "time":
      return /^(\d{0,4}|\d{1,2}(:\d{0,2}){0,2})\s*([ap]\.?(m\.?)?)?$/i.test(value);
    case "special":
      if (format.what === "zip") return /^\d{0,5}$/.test(value);
      if (format.what === "zip4") return /^\d{0,5}[-. ]?\d{0,4}$/.test(value);
      if (format.what === "ssn") return /^\d{0,3}[-. ]?\d{0,2}[-. ]?\d{0,4}$/.test(value);
      return /^(\(\d{0,3}(\)[-. ]?\d{0,3})?|\d{0,3}[-. ]?\d{0,3})[-. ]?\d{0,4}$/.test(value);
    default:
      return true;
  }
}
