/**
 * The arithmetic of the organize dialogs: page ranges, units, paper sizes,
 * page labels and stamp text. No React and no drawing, so it can be tested.
 */
import type { HeaderFooter, LabelRange, Margins, PageRange, PageSize, Slot, Watermark } from "../../engine/organize-types";
import type { Rgb } from "../../engine/types";

// ---- Which pages -----------------------------------------------------------

/**
 * Read a list of runs such as "1-5, 8, 11-13" into zero-based inclusive
 * ranges, sorted, with runs that overlap or touch joined so that no page is
 * named twice. Returns a message in `error` when it cannot be read.
 */
export function parseRanges(text: string, pageCount: number): PageRange[] | { error: string } {
  const parts = text
    .replace(/\s*[-–]\s*/g, "-")
    .split(/[,;\s]+/)
    .filter(Boolean);
  if (!parts.length) return { error: "Type the page numbers, for example 1-5, 8." };
  const runs: [number, number][] = [];
  for (const part of parts) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!match) return { error: `"${part}" is not a page number or a page range such as 2-5.` };
    const from = Number(match[1]);
    const to = Number(match[2] ?? match[1]);
    if (from > to) return { error: `In "${part}", the first page is larger than the last page. Type the smaller page first.` };
    if (from < 1 || to > pageCount) {
      return { error: pageCount === 1 ? "This document has only 1 page." : `Page numbers must be from 1 to ${pageCount}.` };
    }
    runs.push([from - 1, to - 1]);
  }
  runs.sort((a, b) => a[0] - b[0]);
  const ranges: PageRange[] = [];
  for (const [from, to] of runs) {
    const last = ranges[ranges.length - 1];
    if (last && from <= last.to + 1) last.to = Math.max(last.to, to);
    else ranges.push({ from, to, subset: "all" });
  }
  return ranges;
}

/** Write ranges as "1-5, 8". The odd or even choice is not part of the text. */
export function formatRanges(ranges: PageRange[]): string {
  return ranges.map(({ from, to }) => (from === to ? `${from + 1}` : `${from + 1}-${to + 1}`)).join(", ");
}

/** Whether a range takes in the zero-based page. */
export function inRange(range: PageRange, page: number): boolean {
  if (page < range.from || page > range.to) return false;
  // Page 1 (index 0) is odd.
  return range.subset === "all" || (page % 2 === 0) === (range.subset === "odd");
}

/** The first zero-based page a range takes in, or null when it takes in none. */
export function firstPage(range: PageRange): number | null {
  if (inRange(range, range.from)) return range.from;
  return inRange(range, range.from + 1) ? range.from + 1 : null;
}

/** What the page range field holds. */
export interface PageChoice {
  which: "all" | "current" | "range";
  /** The typed range, kept while another choice is in force. */
  text: string;
  subset: PageRange["subset"];
}

/** The field's starting state: all pages, or what an existing range says. */
export function choiceFromRange(range: PageRange | null | undefined, pageCount: number): PageChoice {
  if (!range) return { which: "all", text: "", subset: "all" };
  const whole = range.from === 0 && range.to >= pageCount - 1;
  const clipped = { ...range, to: Math.min(range.to, pageCount - 1) };
  return { which: whole ? "all" : "range", text: whole ? "" : formatRanges([clipped]), subset: range.subset };
}

/**
 * The ranges a choice stands for, or why it cannot be used. With `single`,
 * only one run of pages is allowed. "Current page" ignores odd and even.
 */
export function resolveRanges(
  choice: PageChoice,
  pageCount: number,
  current: number,
  single = false,
): PageRange[] | { error: string } {
  if (choice.which === "current") return [{ from: current, to: current, subset: "all" }];
  const parsed =
    choice.which === "all"
      ? [{ from: 0, to: pageCount - 1, subset: "all" as const }]
      : parseRanges(choice.text, pageCount);
  if ("error" in parsed) return parsed;
  if (single && parsed.length > 1) return { error: "Type one page range, for example 3-10." };
  const ranges = parsed.map((r) => ({ ...r, subset: choice.subset })).filter((r) => firstPage(r) !== null);
  return ranges.length ? ranges : { error: `The selected pages include no ${choice.subset} pages.` };
}

// ---- Lengths ---------------------------------------------------------------

export type Unit = "in" | "mm" | "pt";

/** Points in one of each unit: 72 pt = 1 in = 25.4 mm. */
const POINTS: Record<Unit, number> = { in: 72, mm: 72 / 25.4, pt: 1 };

export const UNIT_OPTIONS: { value: Unit; label: string }[] = [
  { value: "in", label: "Inches" },
  { value: "mm", label: "Millimeters" },
  { value: "pt", label: "Points" },
];

export const toPoints = (value: number, unit: Unit) => value * POINTS[unit];

export const fromPoints = (points: number, unit: Unit) => points / POINTS[unit];

/** A length in points as text in a unit, rounded for display only; empty when it is not a number. */
export function formatLength(points: number, unit: Unit): string {
  if (!Number.isFinite(points)) return "";
  return String(Number(fromPoints(points, unit).toFixed(unit === "in" ? 3 : unit === "mm" ? 2 : 1)));
}

/** A typed number, with a point or a comma for decimals; NaN when it is not one. */
export function parseNumber(text: string): number {
  const t = text.trim().replace(",", ".");
  return /^-?(\d+(\.\d*)?|\.\d+)$/.test(t) ? Number(t) : NaN;
}

/** A typed whole number from `min` to `max`, or NaN. */
export function parseWhole(text: string, min: number, max: number): number {
  const n = /^\d+$/.test(text.trim()) ? Number(text) : NaN;
  return n >= min && n <= max ? n : NaN;
}

// ---- Paper sizes -----------------------------------------------------------

/** The smallest and largest page a PDF viewer is required to handle, in points. */
export const MIN_SIDE = 3;
export const MAX_SIDE = 14_400;

export type SizeName = "Letter" | "Legal" | "Tabloid" | "A3" | "A4" | "A5";
export type Orientation = "portrait" | "landscape";

const mm = (width: number, height: number): PageSize => ({ width: toPoints(width, "mm"), height: toPoints(height, "mm") });

/** The standard sizes, upright, in points. */
export const STANDARD_SIZES: Record<SizeName, PageSize> = {
  Letter: { width: 612, height: 792 },
  Legal: { width: 612, height: 1008 },
  Tabloid: { width: 792, height: 1224 },
  A3: mm(297, 420),
  A4: mm(210, 297),
  A5: mm(148, 210),
};

export function standardSize(name: SizeName, orientation: Orientation): PageSize {
  const { width, height } = STANDARD_SIZES[name];
  return orientation === "portrait" ? { width, height } : { width: height, height: width };
}

export const orientationOf = ({ width, height }: PageSize): Orientation => (width > height ? "landscape" : "portrait");

/** The standard name of a size, either way up, to within a point; null when it has none. */
export function sizeName(size: PageSize): SizeName | null {
  const names = Object.keys(STANDARD_SIZES) as SizeName[];
  const way = orientationOf(size);
  return (
    names.find((name) => {
      const s = standardSize(name, way);
      return Math.abs(s.width - size.width) <= 1 && Math.abs(s.height - size.height) <= 1;
    }) ?? null
  );
}

/** A size for people, such as "8.5 × 11 in". */
export function describeSize({ width, height }: PageSize, unit: Unit): string {
  return `${formatLength(width, unit)} × ${formatLength(height, unit)} ${unit}`;
}

// ---- Cropping --------------------------------------------------------------

export type Edge = keyof Margins;

/** Margins clamped so that at least a smallest page is left, moving only the named edges. */
export function moveEdges(margins: Margins, media: PageSize, moves: Partial<Margins>): Margins {
  const next = { ...margins };
  const opposite: Record<Edge, Edge> = { left: "right", right: "left", top: "bottom", bottom: "top" };
  for (const edge of Object.keys(moves) as Edge[]) {
    const side = edge === "left" || edge === "right" ? media.width : media.height;
    const most = Math.max(0, side - next[opposite[edge]] - MIN_SIDE);
    next[edge] = Math.min(most, Math.max(0, next[edge] + moves[edge]!));
  }
  return next;
}

/** The whole crop rectangle moved by (dx, dy) points, keeping its size and staying on the sheet. */
export function moveBox(margins: Margins, dx: number, dy: number): Margins {
  const x = Math.min(margins.right, Math.max(-margins.left, dx));
  const y = Math.min(margins.bottom, Math.max(-margins.top, dy));
  return { left: margins.left + x, right: margins.right - x, top: margins.top + y, bottom: margins.bottom - y };
}

/** What is wrong with each edge's margin, for those that are wrong. */
export function marginErrors(margins: Margins, media: PageSize): Partial<Record<Edge, string>> {
  const errors: Partial<Record<Edge, string>> = {};
  for (const edge of ["left", "top", "right", "bottom"] as const) {
    if (!(margins[edge] >= 0)) errors[edge] = "Type 0 or a larger number.";
  }
  if (!errors.left && !errors.right && media.width - margins.left - margins.right < MIN_SIDE) {
    errors.right = "These margins remove the full width.";
  }
  if (!errors.top && !errors.bottom && media.height - margins.top - margins.bottom < MIN_SIDE) {
    errors.bottom = "These margins remove the full height.";
  }
  return errors;
}

// ---- Page labels -----------------------------------------------------------

function roman(n: number): string {
  const table: [number, string][] = [
    [1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"],
    [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"],
  ];
  let out = "";
  for (const [value, digits] of table) {
    for (; n >= value; n -= value) out += digits;
  }
  return out;
}

/** a to z, then aa to zz, then aaa, as PDF page labels count. */
const letters = (n: number) => String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.floor((n - 1) / 26) + 1);

/** The label of the page that has number `n` in a range of the given style and prefix. */
export function pageLabel({ style, prefix }: Pick<LabelRange, "style" | "prefix">, n: number): string {
  switch (style) {
    case "decimal":
      return prefix + n;
    case "roman":
      return prefix + roman(n);
    case "ROMAN":
      return prefix + roman(n).toUpperCase();
    case "letters":
      return prefix + letters(n);
    case "LETTERS":
      return prefix + letters(n).toUpperCase();
    case "none":
      return prefix;
  }
}

/** The labels of the first `howMany` pages of a range. */
export function sampleLabels(range: LabelRange, howMany: number): string[] {
  return Array.from({ length: Math.max(0, howMany) }, (_, i) => pageLabel(range, range.start + i));
}

// ---- Headers and footers ---------------------------------------------------

export const SLOTS: { slot: Slot; label: string }[] = [
  { slot: "headerLeft", label: "Header left" },
  { slot: "headerCenter", label: "Header center" },
  { slot: "headerRight", label: "Header right" },
  { slot: "footerLeft", label: "Footer left" },
  { slot: "footerCenter", label: "Footer center" },
  { slot: "footerRight", label: "Footer right" },
];

/**
 * The six texts as they read on a zero-based page, all empty for a page
 * outside the range. As the engine writes them: the page number counts every
 * page from the start of the range, while the Bates number counts only the
 * pages stamped, so an odd or even choice leaves no gaps in it.
 */
export function previewText(spec: HeaderFooter, pageIndex: number, pageCount: number): Record<Slot, string> {
  const offset = pageIndex - spec.range.from;
  let stampedBefore = 0;
  for (let p = spec.range.from; p < pageIndex; p++) if (inRange(spec.range, p)) stampedBefore++;
  const bates = spec.bates;
  const values: Record<string, string> = {
    n: String(spec.startNumber + offset),
    N: String(pageCount),
    date: spec.dateText,
    file: spec.fileName,
    bates: bates ? bates.prefix + String(bates.start + stampedBefore).padStart(bates.digits, "0") + bates.suffix : "",
  };
  const shown = inRange(spec.range, pageIndex);
  return Object.fromEntries(
    SLOTS.map(({ slot }) => [
      slot,
      // One pass, so that a file name holding "<<n>>" is left as it is.
      shown ? (spec.slots[slot] ?? "").replace(/<<(n|N|date|file|bates)>>/g, (_, name: string) => values[name]) : "",
    ]),
  ) as Record<Slot, string>;
}

// ---- Watermarks ------------------------------------------------------------

/**
 * Where a watermark's middle goes, in page space: the page's centre, or a quarter of the way
 * in from the named edge, moved by `dx` to the right and `dy` down, as the engine places it.
 */
export function watermarkCenter(position: Watermark["position"], page: PageSize): { x: number; y: number } {
  const share = { left: 0.25, top: 0.25, center: 0.5, right: 0.75, bottom: 0.75 };
  return { x: page.width * share[position.x] + position.dx, y: page.height * share[position.y] + position.dy };
}

// ---- Colors ----------------------------------------------------------------

export interface NamedColor {
  name: string;
  rgb: Rgb;
}

/** The colors of the tool rail's swatches, with black and gray, for text on a page. */
export const INK_COLORS: NamedColor[] = [
  { name: "Black", rgb: [0, 0, 0] },
  { name: "Gray", rgb: [0.5, 0.5, 0.5] },
  { name: "Yellow", rgb: [1, 0.9, 0] },
  { name: "Green", rgb: [0.3, 0.85, 0.3] },
  { name: "Blue", rgb: [0.2, 0.5, 1] },
  { name: "Red", rgb: [0.9, 0.1, 0.1] },
  { name: "Orange", rgb: [1, 0.55, 0] },
];

/** Pale colors to go behind a page's content. */
export const PAPER_COLORS: NamedColor[] = [
  { name: "Cream", rgb: [1, 0.97, 0.88] },
  { name: "Pale yellow", rgb: [1, 0.98, 0.7] },
  { name: "Pale green", rgb: [0.87, 0.96, 0.85] },
  { name: "Pale blue", rgb: [0.86, 0.92, 1] },
  { name: "Pale pink", rgb: [1, 0.9, 0.92] },
  { name: "Light gray", rgb: [0.92, 0.92, 0.92] },
  { name: "White", rgb: [1, 1, 1] },
];

export const sameColor = (a: Rgb, b: Rgb) => a.every((v, i) => Math.abs(v - b[i]) < 0.02);
