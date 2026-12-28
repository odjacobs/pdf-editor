/// Types for preflight: checking a document against a profile of
/// print-production rules, and fixing what can be fixed. Lengths are in
/// points; page geometry is in page space (origin at the page's top-left,
/// y down), as in types.ts. Page numbers are zero-based.
import type { Standard } from "./convert-types";
import type { DocInfo, Rect } from "./types";

export type Severity = "error" | "warning" | "info";

/** Each thing that can be looked for. What each means is said in preflight-profiles.ts. */
export type CheckId =
  | "font-not-embedded"
  | "font-not-subset"
  | "font-type3"
  | "text-small"
  | "image-low-res"
  | "image-low-res-bw"
  | "image-high-res"
  | "image-low-quality"
  | "color-rgb"
  | "color-cmyk"
  | "color-gray"
  | "color-lab"
  | "color-icc"
  | "color-spot"
  | "hairline"
  | "transparency"
  | "overprint"
  | "white-overprint"
  | "layers"
  | "annotations"
  | "annotations-printing"
  | "scripts"
  | "attachments"
  | "media"
  | "encryption"
  | "page-size"
  | "page-rotation"
  | "boxes-missing"
  | "bleed-small"
  | "empty-page"
  | "pdf-version"
  | "damaged";

export interface CheckSetting {
  severity: Severity;
  /** The number the check holds things to (points, pixels per inch, JPEG quality, PDF version), for the checks that have one. */
  limit?: number;
}

/** A named set of checks. Plain data: it is stored and passed about as JSON. */
export interface PreflightProfile {
  name: string;
  description?: string;
  /** The checks to make; one left out is not made. */
  checks: Partial<Record<CheckId, CheckSetting>>;
  /** Also hold the document to this standard (through the standards check). */
  standard?: Standard;
}

/** What a finding is about, where one check looks at several kinds of thing. */
export type ObjectKind = "text" | "picture" | "drawing";

/** One place something was found. */
export interface PreflightPlace {
  /** -1 for what belongs to the document as a whole. */
  page: number;
  box?: Rect;
  detail: string;
}

export interface PreflightGroup {
  /** The check and, where it has one, the kind of thing: unique among a result's groups. */
  key: string;
  check: CheckId | "standard";
  object?: ObjectKind;
  severity: Severity;
  title: string;
  /** How many times it was found; `places` lists only the first of them. */
  count: number;
  /** Every page it is on, in order. */
  pages: number[];
  places: PreflightPlace[];
  /** For "standard": the rule that was broken. */
  rule?: string;
}

export interface FontEntry {
  /** The font's number in the file, or its name when it has none. */
  id: string;
  name: string;
  type: string;
  embedded: boolean;
  subset: boolean;
  pages: number[];
}

export interface PictureEntry {
  id: string;
  /** The first page it is on. */
  page: number;
  width: number;
  height: number;
  /** The fewest pixels per inch it is shown at. */
  ppi: number;
  color: string;
  bits: number;
  /** How its data is packed, such as "DCTDecode". */
  filter: string;
  bytes: number;
}

export interface BoxEntry {
  /** Each box as [left, bottom, right, top] in the page's own coordinates; null where the page has none. */
  media: number[];
  crop: number[] | null;
  trim: number[] | null;
  bleed: number[] | null;
  rotate: number;
  pages: number[];
}

export interface Inventory {
  fonts: FontEntry[];
  pictures: PictureEntry[];
  /** Names of the color spaces drawn with. */
  colorSpaces: string[];
  spots: string[];
  boxes: BoxEntry[];
}

export interface PreflightResult {
  profile: string;
  standard?: Standard;
  /** Pages in the document, and how many of them this result covers, from `first`. */
  pageCount: number;
  first: number;
  analyzed: number;
  groups: PreflightGroup[];
  inventory: Inventory;
}

export type PreflightFix =
  /** Put the standard fonts' programs in the file for those that are named and not there. */
  | { kind: "embed-fonts" }
  /** Make every stroked line at least this wide on the page. */
  | { kind: "thicken-lines"; width: number }
  /** Convert color where content streams and pictures allow. */
  | { kind: "convert-color"; to: "gray" | "cmyk"; from: "rgb" | "all" }
  /** Draw comments and form fields into their pages. */
  | { kind: "flatten-annotations" }
  /** Remove switched-off layers' content, and the layers themselves. */
  | { kind: "flatten-layers" }
  | { kind: "remove-scripts" }
  | { kind: "remove-attachments" }
  /** Give pages a TrimBox and BleedBox with this much bleed. */
  | { kind: "set-boxes"; bleed: number }
  /** Bring pictures with more pixels per inch than `above` down to `to`. */
  | { kind: "downsample"; above: number; to: number };

export interface PreflightFixResult {
  info: DocInfo;
  /** How many things were changed; 0 means the document is as it was. */
  changed: number;
  /** What could not be done, or was done in a way worth knowing. */
  notes: string[];
}

/** What the engine does for preflight: checking a document against a profile of print-production rules, and fixing what can be fixed. */
export interface PreflightApi {
  /**
   * Look through `count` pages from `first` (all of them when not given).
   * What belongs to the document as a whole, the standards check among it,
   * comes with the stretch that starts at page 0. Stretches are put together
   * with mergeResults (preflight-profiles.ts).
   */
  preflight(profile: PreflightProfile, stretch?: { first: number; count: number }): PreflightResult;
  /** One change to the open document, as one step to undo. */
  preflightFix(fix: PreflightFix): PreflightFixResult;
  /** The result written out as a PDF of its own. */
  preflightReport(result: PreflightResult, documentName: string): Uint8Array;
}
