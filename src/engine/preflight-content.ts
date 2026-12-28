/// Reading content streams for preflight: the operators with their operands
/// and where they stand in the source, and a walk through them that keeps the
/// graphics state and tells of everything painted. The checks look through it,
/// and the fix-ups that rewrite content use the same walk, so that what is
/// found is what gets changed.
import type * as MuPDF from "mupdf";
import type { Rect } from "./types";

type Obj = MuPDF.PDFObject;

export const nameOf = (value: Obj) => (value.isName() ? value.asName() : "");
export const numberOf = (value: Obj, otherwise = 0) => (value.isNumber() ? value.asNumber() : otherwise);
export const items = (value: Obj): Obj[] => (value.isArray() ? Array.from({ length: value.length }, (_, k) => value.get(k)) : value.isNull() ? [] : [value]);

// ---- Lexing ------------------------------------------------------------------

export type Value = number | { name: string } | { string: string } | { array: Value[] } | { dict: Map<string, Value> } | boolean | null;

export interface Op {
  op: string;
  args: Value[];
  /** Where the first operand (or the operator, with none) starts, and where the operator ends. */
  start: number;
  end: number;
}

const SPACE = "\0\t\n\f\r ";
const DELIMITER = SPACE + "()<>[]{}/%";

export function lex(source: string): Op[] {
  const ops: Op[] = [];
  let i = 0;
  const skip = () => {
    for (;;) {
      if (i < source.length && SPACE.includes(source[i])) i++;
      else if (source[i] === "%") while (i < source.length && source[i] !== "\n" && source[i] !== "\r") i++;
      else return;
    }
  };
  const word = () => {
    const from = i;
    while (i < source.length && !DELIMITER.includes(source[i])) i++;
    return source.slice(from, i);
  };
  const literal = (): string => {
    let out = "";
    let depth = 0;
    i++;
    while (i < source.length) {
      const c = source[i++];
      if (c === "\\") {
        const e = source[i++] ?? "";
        const simple = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" }[e as "n"];
        if (simple) out += simple;
        else if (e >= "0" && e <= "7") {
          let digits = e;
          while (digits.length < 3 && source[i] >= "0" && source[i] <= "7") digits += source[i++];
          out += String.fromCharCode(parseInt(digits, 8) & 255);
        } else if (e === "\r") {
          if (source[i] === "\n") i++;
        } else if (e !== "\n") out += e;
      } else if (c === "(") {
        depth++;
        out += c;
      } else if (c === ")") {
        if (!depth--) break;
        out += c;
      } else out += c;
    }
    return out;
  };
  /** The next value; undefined when what comes is an operator (left unread) or the end. */
  const value = (depth: number): Value | undefined => {
    skip();
    const c = source[i];
    if (c === undefined) return undefined;
    if (c === "/") {
      i++;
      return { name: word().replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) };
    }
    if (c === "(") return { string: literal() };
    if (source.startsWith("<<", i)) {
      i += 2;
      const dict = new Map<string, Value>();
      for (;;) {
        skip();
        if (i >= source.length) break;
        if (source.startsWith(">>", i)) {
          i += 2;
          break;
        }
        const key = depth < 20 ? value(depth + 1) : undefined;
        if (!key || typeof key !== "object" || !("name" in key)) {
          if (key === undefined) i++;
          continue;
        }
        dict.set(key.name, value(depth + 1) ?? null);
      }
      return { dict };
    }
    if (c === "<") {
      const close = source.indexOf(">", i);
      const hex = source.slice(i + 1, close < 0 ? source.length : close).replace(/[^0-9a-fA-F]/g, "");
      i = close < 0 ? source.length : close + 1;
      let out = "";
      for (let k = 0; k < hex.length; k += 2) out += String.fromCharCode(parseInt(hex.slice(k, k + 2).padEnd(2, "0"), 16));
      return { string: out };
    }
    if (c === "[") {
      i++;
      const array: Value[] = [];
      for (;;) {
        skip();
        if (i >= source.length) break;
        if (source[i] === "]") {
          i++;
          break;
        }
        const item = depth < 20 ? value(depth + 1) : undefined;
        if (item === undefined) i++;
        else array.push(item);
      }
      return { array };
    }
    if (/[-+.0-9]/.test(c)) {
      const from = i;
      const n = Number(word());
      if (!Number.isNaN(n)) return n;
      i = from;
      return undefined;
    }
    const from = i;
    const text = word();
    if (text === "true") return true;
    if (text === "false") return false;
    if (text === "null") return null;
    i = from;
    return undefined;
  };

  let args: Value[] = [];
  let start = -1;
  for (;;) {
    skip();
    if (i >= source.length) break;
    const at = i;
    const next = value(0);
    if (next !== undefined) {
      if (start < 0) start = at;
      args.push(next);
      continue;
    }
    let op = word();
    if (!op) op = source[i++]; // A stray bracket: told of as an operator nobody knows.
    if (start < 0) start = at;
    if (op === "BI") {
      // An inline picture: its entries, "ID", its data, "EI".
      const dict = new Map<string, Value>();
      for (;;) {
        const key = value(0);
        if (!key || typeof key !== "object" || !("name" in key)) break;
        dict.set(key.name, value(0) ?? null);
      }
      skip();
      word(); // ID
      const end = /[\0\t\n\f\r ]EI(?![^\0\t\n\f\r ()<>[\]{}/%])/g;
      end.lastIndex = i;
      const found = end.exec(source);
      i = found ? end.lastIndex : source.length;
      ops.push({ op, args: [{ dict }], start, end: i });
    } else ops.push({ op, args, start, end: i });
    args = [];
    start = -1;
  }
  return ops;
}

export function latin1(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return text;
}

// ---- Color spaces --------------------------------------------------------------

export interface Space {
  /** What the numbers mean. "tint" is a Separation or DeviceN space, "other" one not understood. */
  model: "gray" | "rgb" | "cmyk" | "lab" | "indexed" | "tint" | "pattern" | "other";
  /** How many numbers a color in it has. */
  n: number;
  /** ICC-based or calibrated. */
  managed: boolean;
  /** Names of the spot inks in it. */
  spots: string[];
  /** For indexed the space the table holds; for tint the alternate; for a pattern the space of an uncolored one's color. */
  base?: Space;
  table?: string;
  /** For tint: the function from tints to the alternate's numbers. */
  tint?: Obj;
  label: string;
}

const plainSpace = (model: Space["model"], n: number, label: string, managed = false): Space => ({ model, n, managed, spots: [], label });
export const GRAY = plainSpace("gray", 1, "DeviceGray");
export const RGB = plainSpace("rgb", 3, "DeviceRGB");
export const CMYK = plainSpace("cmyk", 4, "DeviceCMYK");

const PROCESS = new Set(["Cyan", "Magenta", "Yellow", "Black", "All", "None"]);

/** The color space `value` stands for, `resources` saying what names mean. */
export function spaceOf(value: Obj, resources: Obj | null, depth = 0): Space {
  const other = plainSpace("other", 0, "unknown");
  if (depth > 6 || value.isNull()) return other;
  const name = value.isArray() ? nameOf(value.get(0)) : nameOf(value);
  if (name === "DeviceGray" || name === "G") return GRAY;
  if (name === "DeviceRGB" || name === "RGB") return RGB;
  if (name === "DeviceCMYK" || name === "CMYK") return CMYK;
  if (name === "Pattern") {
    const under = value.isArray() && value.length > 1 ? spaceOf(value.get(1), resources, depth + 1) : undefined;
    return { ...plainSpace("pattern", under?.n ?? 0, "Pattern"), base: under };
  }
  if (!value.isArray()) {
    const named = resources?.isDictionary() ? resources.get("ColorSpace", name) : null;
    return named && !named.isNull() ? spaceOf(named, resources, depth + 1) : other;
  }
  if (name === "ICCBased") {
    const n = numberOf(value.get(1).get("N"));
    return n === 1 ? plainSpace("gray", 1, "ICC gray", true) : n === 3 ? plainSpace("rgb", 3, "ICC RGB", true) : n === 4 ? plainSpace("cmyk", 4, "ICC CMYK", true) : other;
  }
  if (name === "CalGray") return plainSpace("gray", 1, "CalGray", true);
  if (name === "CalRGB") return plainSpace("rgb", 3, "CalRGB", true);
  if (name === "Lab") return plainSpace("lab", 3, "Lab");
  if (name === "Indexed" || name === "I") {
    const base = spaceOf(value.get(1), resources, depth + 1);
    const lookup = value.get(3);
    let table = "";
    if (lookup.isStream()) table = latin1(lookup.readStream().asUint8Array());
    else if (lookup.isString()) table = latin1(lookup.asByteString());
    return { ...plainSpace("indexed", 1, `Indexed ${base.label}`, base.managed), spots: base.spots, base, table };
  }
  if (name === "Separation" || name === "DeviceN") {
    const names = name === "Separation" ? [nameOf(value.get(1))] : items(value.get(1)).map(nameOf);
    const base = spaceOf(value.get(2), resources, depth + 1);
    return { ...plainSpace("tint", names.length, `${name} (${names.join(", ")})`, base.managed), spots: names.filter((n) => !PROCESS.has(n)), base, tint: value.get(3) };
  }
  return other;
}

/** The color a space starts out as when it is chosen. */
export const initialColor = (space: Space): number[] =>
  space.model === "cmyk" ? [0, 0, 0, 1] : space.model === "tint" ? Array(space.n).fill(1) : Array(space.n).fill(0);

/** Whether a color is the white of the paper: nothing is printed for it. */
export function isWhite(space: Space, color: number[]): boolean {
  if (space.model === "gray") return color[0] >= 0.999;
  if (space.model === "rgb") return color.length === 3 && color.every((c) => c >= 0.999);
  if (space.model === "cmyk" || space.model === "tint") return color.length > 0 && color.every((c) => c <= 0.001);
  return false;
}

// ---- Fonts -----------------------------------------------------------------------

export interface Font {
  id: string;
  name: string;
  type: string;
  subset: boolean;
  embedded: boolean;
  type3: boolean;
  /** Bytes for each character code. */
  bytes: 1 | 2;
  /** The width of a code, in text space units (of the size). */
  width: (code: number) => number;
}

export function fontOf(font: Obj): Font {
  const subtype = nameOf(font.get("Subtype"));
  const base = nameOf(font.get("BaseFont")) || nameOf(font.get("Name")) || "unnamed";
  const composite = subtype === "Type0";
  const inner = composite ? font.get("DescendantFonts", 0) : font;
  const embedded = subtype === "Type3" || ["FontFile", "FontFile2", "FontFile3"].some((key) => inner.get("FontDescriptor", key).isStream());
  const widths = new Map<number, number>();
  let otherwise = 0.5;
  if (composite) {
    otherwise = numberOf(inner.get("DW"), 1000) / 1000;
    const w = inner.get("W");
    for (let k = 0; w.isArray() && k + 1 < w.length; ) {
      const first = numberOf(w.get(k));
      const next = w.get(k + 1);
      if (next.isArray()) {
        for (let j = 0; j < next.length; j++) widths.set(first + j, numberOf(next.get(j)) / 1000);
        k += 2;
      } else {
        for (let code = first; code <= Math.min(numberOf(next), first + 65535); code++) widths.set(code, numberOf(w.get(k + 2)) / 1000);
        k += 3;
      }
    }
  } else {
    const list = font.get("Widths");
    // A Type 3 font's widths are in its own glyph space, which its matrix brings to text space.
    const unit = subtype === "Type3" ? Math.abs(numberOf(font.get("FontMatrix", 0), 0.001)) : 0.001;
    const first = numberOf(font.get("FirstChar"));
    for (let j = 0; list.isArray() && j < list.length; j++) widths.set(first + j, numberOf(list.get(j)) * unit);
  }
  return {
    id: font.isIndirect() ? String(font.asIndirect()) : base,
    name: base.replace(/^[A-Z]{6}\+/, ""),
    type: composite ? (nameOf(inner.get("Subtype")) === "CIDFontType2" ? "TrueType (CID)" : "Type 1 (CID)") : subtype === "Type3" ? "Type 3" : subtype === "TrueType" ? "TrueType" : "Type 1",
    subset: /^[A-Z]{6}\+/.test(base),
    embedded,
    type3: subtype === "Type3",
    bytes: composite ? 2 : 1,
    width: (code) => widths.get(code) ?? otherwise,
  };
}

// ---- Geometry ----------------------------------------------------------------------

export type Matrix = [number, number, number, number, number, number];
export const times = (m: Matrix, n: Matrix): Matrix => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3], m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];
const apply = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

export function boundsOf(m: Matrix, points: number[]): Rect {
  const out: Rect = [Infinity, Infinity, -Infinity, -Infinity];
  for (let k = 0; k + 1 < points.length; k += 2) {
    const [x, y] = apply(m, points[k], points[k + 1]);
    out[0] = Math.min(out[0], x);
    out[1] = Math.min(out[1], y);
    out[2] = Math.max(out[2], x);
    out[3] = Math.max(out[3], y);
  }
  return out;
}

/** The least and the most a length is stretched by a matrix (its singular values). */
export function scales(m: Matrix): [number, number] {
  const [a, b, c, d] = m;
  const q = a * a + b * b + c * c + d * d;
  const det = Math.abs(a * d - b * c);
  const root = Math.sqrt(Math.max(0, q * q - 4 * det * det));
  return [Math.sqrt(Math.max(0, (q - root) / 2)), Math.sqrt((q + root) / 2)];
}

export const matrixOf = (value: Obj, otherwise: Matrix = [1, 0, 0, 1, 0, 0]): Matrix =>
  value.isArray() && value.length === 6 ? ([0, 1, 2, 3, 4, 5].map((k) => numberOf(value.get(k))) as Matrix) : otherwise;

// ---- The walk ------------------------------------------------------------------------

export interface State {
  ctm: Matrix;
  fill: Space;
  fillColor: number[];
  stroke: Space;
  strokeColor: number[];
  width: number;
  overprintFill: boolean;
  overprintStroke: boolean;
  /** Something that lets what is under show through: less than full opacity, a blend, a soft mask. */
  alphaFill: boolean;
  alphaStroke: boolean;
  blend: boolean;
  font: Font | null;
  size: number;
  charSpace: number;
  wordSpace: number;
  hScale: number;
  leading: number;
  rise: number;
  render: number;
}

export const initialState = (ctm: Matrix): State => ({
  ctm, fill: GRAY, fillColor: [0], stroke: GRAY, strokeColor: [0], width: 1,
  overprintFill: false, overprintStroke: false, alphaFill: false, alphaStroke: false, blend: false,
  font: null, size: 0, charSpace: 0, wordSpace: 0, hScale: 1, leading: 0, rise: 0, render: 0,
});

/** Where a walk is: the content of a page, or of a form or pattern, with what its names mean. */
export interface Frame {
  source: string;
  resources: Obj;
  /** The form or pattern whose content this is; null for a page's own. */
  stream: Obj | null;
}

export interface Paint {
  kind: "path" | "text" | "image" | "shading";
  box: Rect;
  state: State;
  fills: boolean;
  strokes: boolean;
  frame: Frame;
  op: Op;
  /** For a path: where the operators that built it start in the source. */
  pathStart?: number;
  /** For a picture: its object, or null for one written into the content. */
  image?: Obj | null;
  /** For a picture or shading: the space of its color. */
  space?: Space;
  inline?: Map<string, Value>;
}

export interface Visitor {
  paint?(paint: Paint): void;
  /** A color is being chosen by the operator `op`; `space` is the space it is in. */
  color?(op: Op, stroke: boolean, space: Space, color: number[], frame: Frame): void;
  /** Something that stops the content being read as written. */
  damaged?(what: string): void;
  /** Called once for each form and tiling pattern walked into, before its content. */
  enter?(stream: Obj): void;
}

const KNOWN = new Set(
  "w J j M d ri i gs q Q cm m l c v y h re S s f F f* B B* b b* n W W* BT ET Tc Tw Tz TL Tf Tr Ts Td TD Tm T* Tj TJ ' \" d0 d1 CS cs SC SCN sc scn G g RG rg K k sh BI Do MP DP BMC BDC EMC BX EX".split(" "),
);

const numbers = (args: Value[]) => args.map((a) => (typeof a === "number" ? a : 0));
const nameArg = (value: Value | undefined) => (value && typeof value === "object" && "name" in value ? value.name : "");

/** Forms and patterns already lexed, so that one drawn on every page is read once. */
export type Cache = Map<number, { source: string; ops: Op[] }>;

/** The content of a form or pattern; null when it cannot be decoded. */
function read(stream: Obj, cache: Cache): { source: string; ops: Op[] } | null {
  const num = stream.isIndirect() ? stream.asIndirect() : 0;
  const held = num ? cache.get(num) : undefined;
  if (held) return held;
  try {
    const source = latin1(stream.readStream().asUint8Array());
    const made = { source, ops: lex(source) };
    if (num) cache.set(num, made);
    return made;
  } catch {
    return null;
  }
}

/**
 * Walk the content `frame` from the state `start`, telling `visitor` of what
 * is painted. Forms and tiling patterns are walked into.
 */
export function walk(frame: Frame, start: State, visitor: Visitor, cache: Cache = new Map(), ops = lex(frame.source), depth = 0, inside = new Set<number>()): void {
  let state = { ...start };
  const stack: State[] = [];
  const resources = frame.resources;
  /** A thing the content names; the object for nothing when it is not there (and nothing may be asked of that but whether it is). */
  const resource = (kind: string, name: string): Obj => (resources.isDictionary() ? resources.get(kind, name) : resources);
  let path: number[] = [];
  let pathStart = -1;
  let textMatrix: Matrix = [1, 0, 0, 1, 0, 0];
  let lineMatrix: Matrix = [1, 0, 0, 1, 0, 0];
  let compatible = 0;
  const damaged = (what: string) => visitor.damaged?.(what);

  const sub = (stream: Obj, state: State, extra: Matrix) => {
    const num = stream.isIndirect() ? stream.asIndirect() : 0;
    if (depth >= 12 || (num && inside.has(num))) return;
    const content = read(stream, cache);
    if (!content) return damaged("The program cannot decode a part of the page");
    visitor.enter?.(stream);
    const own = stream.get("Resources");
    const within = new Set(inside);
    if (num) within.add(num);
    walk({ source: content.source, resources: own.isDictionary() ? own : resources, stream }, { ...state, ctm: times(extra, state.ctm) }, visitor, cache, content.ops, depth + 1, within);
  };

  const setColor = (op: Op, stroke: boolean, space: Space, color: number[]) => {
    if (stroke) [state.stroke, state.strokeColor] = [space, color];
    else [state.fill, state.fillColor] = [space, color];
    visitor.color?.(op, stroke, space, color, frame);
  };

  const paintPath = (op: Op, fills: boolean, strokes: boolean) => {
    if (path.length) {
      const box = boundsOf(state.ctm, path);
      if (strokes) {
        const half = (state.width * scales(state.ctm)[1]) / 2;
        box[0] -= half;
        box[1] -= half;
        box[2] += half;
        box[3] += half;
      }
      visitor.paint?.({ kind: "path", box, state, fills, strokes, frame, op, pathStart });
    }
    path = [];
    pathStart = -1;
  };

  const show = (op: Op, parts: Value[]) => {
    const font = state.font;
    if (!font) return damaged("Text has no selected font");
    let advance = 0;
    let glyphs = 0;
    for (const part of parts) {
      if (typeof part === "number") advance -= (part / 1000) * state.size * state.hScale;
      else if (part && typeof part === "object" && "string" in part) {
        const s = part.string;
        for (let k = 0; k + font.bytes <= s.length; k += font.bytes) {
          const code = font.bytes === 2 ? s.charCodeAt(k) * 256 + s.charCodeAt(k + 1) : s.charCodeAt(k);
          advance += (font.width(code) * state.size + state.charSpace + (font.bytes === 1 && code === 32 ? state.wordSpace : 0)) * state.hScale;
          glyphs++;
        }
      }
    }
    if (glyphs) {
      const m = times(textMatrix, state.ctm);
      const [low, high] = [state.rise - 0.2 * state.size, state.rise + 0.8 * state.size];
      const box = boundsOf(m, [0, low, advance, low, advance, high, 0, high]);
      const mode = state.render % 4;
      visitor.paint?.({ kind: "text", box, state: { ...state, ctm: m }, fills: mode === 0 || mode === 2, strokes: mode === 1 || mode === 2, frame, op });
    }
    textMatrix = times([1, 0, 0, 1, advance, 0], textMatrix);
  };

  const moveLine = (x: number, y: number) => {
    lineMatrix = times([1, 0, 0, 1, x, y], lineMatrix);
    textMatrix = lineMatrix;
  };

  for (const op of ops) {
    const a = op.args;
    switch (op.op) {
      case "q":
        stack.push({ ...state });
        break;
      case "Q":
        state = stack.pop() ?? state;
        break;
      case "cm":
        if (a.length >= 6) state.ctm = times(numbers(a.slice(-6)) as Matrix, state.ctm);
        break;
      case "w":
        state.width = numbers(a)[0] ?? state.width;
        break;
      case "gs": {
        const gs = resource("ExtGState", nameArg(a[0]));
        if (!gs.isDictionary()) {
          damaged("A graphics setting that the page uses is missing");
          break;
        }
        if (gs.get("LW").isNumber()) state.width = gs.get("LW").asNumber();
        const flag = (key: string) => gs.get(key).isBoolean() && gs.get(key).asBoolean();
        if (!gs.get("OP").isNull()) {
          state.overprintStroke = flag("OP");
          if (gs.get("op").isNull()) state.overprintFill = flag("OP");
        }
        if (!gs.get("op").isNull()) state.overprintFill = flag("op");
        if (gs.get("CA").isNumber()) state.alphaStroke = gs.get("CA").asNumber() < 1;
        if (gs.get("ca").isNumber()) state.alphaFill = gs.get("ca").asNumber() < 1;
        const blend = gs.get("BM");
        const mode = blend.isArray() ? nameOf(blend.get(0)) : nameOf(blend);
        const soft = gs.get("SMask");
        if (mode || !soft.isNull()) state.blend = (!!mode && mode !== "Normal" && mode !== "Compatible") || soft.isDictionary();
        const font = gs.get("Font");
        if (font.isArray()) [state.font, state.size] = [fontOf(font.get(0)), numberOf(font.get(1))];
        break;
      }
      case "m":
      case "l":
      case "c":
      case "v":
      case "y":
        if (pathStart < 0) pathStart = op.start;
        path.push(...numbers(a));
        break;
      case "re": {
        if (pathStart < 0) pathStart = op.start;
        const [x, y, w, h] = numbers(a);
        path.push(x, y, x + w, y, x + w, y + h, x, y + h);
        break;
      }
      case "S":
      case "s":
        paintPath(op, false, true);
        break;
      case "f":
      case "F":
      case "f*":
        paintPath(op, true, false);
        break;
      case "B":
      case "B*":
      case "b":
      case "b*":
        paintPath(op, true, true);
        break;
      case "n":
        path = [];
        pathStart = -1;
        break;
      case "g":
      case "G":
        setColor(op, op.op === "G", GRAY, numbers(a));
        break;
      case "rg":
      case "RG":
        setColor(op, op.op === "RG", RGB, numbers(a));
        break;
      case "k":
      case "K":
        setColor(op, op.op === "K", CMYK, numbers(a));
        break;
      case "cs":
      case "CS": {
        const space = spaceOf(namedSpace(resources, nameArg(a[0])), resources);
        if (space.model === "other") damaged("A color space that the page uses is missing or unknown");
        setColor(op, op.op === "CS", space, initialColor(space));
        break;
      }
      case "sc":
      case "scn":
      case "SC":
      case "SCN": {
        const stroke = op.op[0] === "S";
        const space = stroke ? state.stroke : state.fill;
        const values = a.filter((v): v is number => typeof v === "number");
        setColor(op, stroke, space, values);
        const pattern = nameArg(a[a.length - 1]);
        if (space.model === "pattern" && pattern) {
          const object = resource("Pattern", pattern);
          if (object.isNull()) damaged("A pattern that the page uses is missing");
          // What an uncolored pattern paints takes the color given here.
          else if (object.isStream() && numberOf(object.get("PatternType")) === 1) {
            const under = space.base ? { ...initialState(state.ctm), fill: space.base, fillColor: values, stroke: space.base, strokeColor: values } : initialState(state.ctm);
            sub(object, under, matrixOf(object.get("Matrix")));
          } else if (numberOf(object.get("PatternType")) === 2) {
            const shaded = spaceOf(object.get("Shading", "ColorSpace"), resources);
            if (stroke) state.stroke = { ...space, base: shaded };
            else state.fill = { ...space, base: shaded };
          }
        }
        break;
      }
      case "sh": {
        const shading = resource("Shading", nameArg(a[0]));
        if (shading.isNull()) {
          damaged("A shading that the page uses is missing");
          break;
        }
        const box = shading.get("BBox");
        const points = box.isArray() ? [0, 1, 2, 1, 2, 3, 0, 3].map((k) => numberOf(box.get(k))) : null;
        // Without a box of its own a shading fills whatever clip is in force, which is not kept track of here.
        visitor.paint?.({ kind: "shading", box: points ? boundsOf(state.ctm, points) : [0, 0, 0, 0], state, fills: true, strokes: false, frame, op, space: spaceOf(shading.get("ColorSpace"), resources) });
        break;
      }
      case "BI": {
        const first = a[0];
        const dict = first && typeof first === "object" && "dict" in first ? first.dict : new Map<string, Value>();
        const spaceValue = dict.get("ColorSpace") ?? dict.get("CS");
        const spaceName = nameArg(spaceValue ?? null);
        const short: Record<string, Space> = { G: GRAY, DeviceGray: GRAY, RGB, DeviceRGB: RGB, CMYK, DeviceCMYK: CMYK };
        const indexed = spaceValue && typeof spaceValue === "object" && "array" in spaceValue ? short[nameArg(spaceValue.array[1])] : undefined;
        const space = short[spaceName] ?? indexed ?? (spaceName ? spaceOf(namedSpace(resources, spaceName), resources) : undefined);
        const mask = (dict.get("ImageMask") ?? dict.get("IM")) === true;
        visitor.paint?.({ kind: "image", box: boundsOf(state.ctm, [0, 0, 1, 0, 1, 1, 0, 1]), state, fills: mask, strokes: false, frame, op, image: null, inline: dict, space: mask ? undefined : space });
        break;
      }
      case "Do": {
        const object = resource("XObject", nameArg(a[0]));
        const subtype = object.isDictionary() ? nameOf(object.get("Subtype")) : "";
        if (subtype === "Image") {
          const mask = object.get("ImageMask").isBoolean() && object.get("ImageMask").asBoolean();
          const space = mask ? undefined : spaceOf(object.get("ColorSpace"), resources);
          visitor.paint?.({ kind: "image", box: boundsOf(state.ctm, [0, 0, 1, 0, 1, 1, 0, 1]), state, fills: mask, strokes: false, frame, op, image: object, space });
        } else if (subtype === "Form" && object.isStream()) {
          sub(object, state, matrixOf(object.get("Matrix")));
        } else if (subtype !== "PS") damaged("An image or form that the page draws is missing");
        break;
      }
      case "BT":
        textMatrix = lineMatrix = [1, 0, 0, 1, 0, 0];
        break;
      case "Tf": {
        const font = resource("Font", nameArg(a[0]));
        if (!font.isDictionary()) damaged("A font that the page uses is missing");
        state.font = font.isDictionary() ? fontOf(font) : null;
        state.size = typeof a[1] === "number" ? a[1] : 0;
        break;
      }
      case "Tc":
        state.charSpace = numbers(a)[0] ?? 0;
        break;
      case "Tw":
        state.wordSpace = numbers(a)[0] ?? 0;
        break;
      case "Tz":
        state.hScale = (numbers(a)[0] ?? 100) / 100;
        break;
      case "TL":
        state.leading = numbers(a)[0] ?? 0;
        break;
      case "Tr":
        state.render = numbers(a)[0] ?? 0;
        break;
      case "Ts":
        state.rise = numbers(a)[0] ?? 0;
        break;
      case "Td":
        moveLine(numbers(a)[0], numbers(a)[1]);
        break;
      case "TD":
        state.leading = -numbers(a)[1];
        moveLine(numbers(a)[0], numbers(a)[1]);
        break;
      case "Tm":
        if (a.length >= 6) textMatrix = lineMatrix = numbers(a.slice(-6)) as Matrix;
        break;
      case "T*":
        moveLine(0, -state.leading);
        break;
      case "Tj":
        show(op, a);
        break;
      case "TJ": {
        const first = a[0];
        show(op, first && typeof first === "object" && "array" in first ? first.array : []);
        break;
      }
      case "'":
        moveLine(0, -state.leading);
        show(op, a);
        break;
      case '"':
        [state.wordSpace, state.charSpace] = numbers(a);
        moveLine(0, -state.leading);
        show(op, a.slice(2));
        break;
      case "BX":
        compatible++;
        break;
      case "EX":
        compatible--;
        break;
      default:
        if (!compatible && !KNOWN.has(op.op)) damaged(`The page has an instruction that PDF does not define ("${op.op.slice(0, 20)}")`);
    }
  }
}

/** What `cs /name` chooses: one of the built-in spaces, or a space from the resources. */
function namedSpace(resources: Obj, name: string): Obj {
  const held = resources.isDictionary() ? resources.get("ColorSpace", name) : resources;
  if (!held.isNull()) return held;
  // A built-in name stands for itself.
  return ["DeviceGray", "DeviceRGB", "DeviceCMYK", "Pattern"].includes(name) ? builtIn(name) : held;
}

let builtIn: (name: string) => Obj = () => {
  throw new Error("No document");
};

/** Say how a name object is made: MuPDF makes them only through a document. */
export function useNames(make: (name: string) => Obj): void {
  builtIn = make;
}
