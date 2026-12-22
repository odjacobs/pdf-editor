// The shapes shared by the page-organizing parts of the engine and the dialogs
// that drive them. Lengths are in points; positions are in page space as the
// reader sees the page (origin at its top-left corner, y down, after rotation).
import type { Rgb } from "./types";

// ---- Which pages -----------------------------------------------------------

/** A run of pages, zero-based and inclusive, optionally only its odd or even ones (by page number: page 1 is odd). */
export interface PageRange {
  from: number;
  to: number;
  subset: "all" | "odd" | "even";
}

// ---- Pages themselves ------------------------------------------------------

/** How much to trim from each edge of a page as the reader sees it. */
export interface Margins {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface PageSize {
  width: number;
  height: number;
}

/** What is known of a page's boxes, as the reader sees the page. */
export interface PageBoxes {
  /** The whole sheet (MediaBox). */
  media: PageSize;
  /** What is cut off the sheet at each edge to give the visible page (CropBox); zeros when nothing is. */
  crop: Margins;
}

/** How page numbers are written from page `from` (zero-based) until the next range begins. */
export interface LabelRange {
  from: number;
  /** "none" writes the prefix alone. */
  style: "decimal" | "roman" | "ROMAN" | "letters" | "LETTERS" | "none";
  prefix: string;
  /** The number the range starts at, 1 or more. */
  start: number;
}

/** How to cut a document into several. */
export type SplitBy =
  | { kind: "count"; pages: number }
  /** A new file wherever a bookmark of this depth (1 is the top) or shallower starts. */
  | { kind: "bookmarks"; level: number }
  /** Files of at most about this many bytes each; a single page larger than that is a file of its own. */
  | { kind: "size"; bytes: number };

/** One of the files a split would make. */
export interface SplitPart {
  /** Zero-based first page and how many. */
  from: number;
  count: number;
  /** A name for it, without extension: from the bookmark, or numbered. */
  name: string;
}

// ---- Things added to every page --------------------------------------------

export type StampFont = "sans" | "serif" | "mono";

/** The six places a header or footer can put text. */
export type Slot = "headerLeft" | "headerCenter" | "headerRight" | "footerLeft" | "footerCenter" | "footerRight";

/**
 * A header and footer. In the text of a slot these stand for values:
 * `<<n>>` the page number, `<<N>>` the number of pages, `<<date>>` the date
 * it was applied (as `dateText`), `<<file>>` the file's name, and
 * `<<bates>>` the page's Bates number when `bates` is given.
 */
export interface HeaderFooter {
  slots: Partial<Record<Slot, string>>;
  font: StampFont;
  size: number;
  color: Rgb;
  /** From the page's edges to the text: top is to the header's baseline area, bottom to the footer's. */
  margins: Margins;
  range: PageRange;
  /** The number `<<n>>` gives the first page of the range. */
  startNumber: number;
  /** What `<<date>>` and `<<file>>` are replaced with, decided by the app when applying. */
  dateText: string;
  fileName: string;
  /** Numbering for `<<bates>>`: prefix, digits padded with zeros, suffix, counting from `start` on the first page of the range. */
  bates?: { prefix: string; suffix: string; start: number; digits: number };
}

/** Text or a picture laid over, or behind, the pages. */
export interface Watermark {
  content: { text: string; font: StampFont; size: number; color: Rgb } | { image: Uint8Array };
  /** Degrees counterclockwise. */
  rotation: number;
  /** 0 (invisible) to 1. */
  opacity: number;
  /** For a picture, or for text when given: its width as a fraction of the page's width. Null leaves text at `size`. */
  scale: number | null;
  /** Where its middle goes: the page's centre, or a quarter of the way in from the named edge; then moved by `dx`, `dy` points. */
  position: { x: "left" | "center" | "right"; y: "top" | "center" | "bottom"; dx: number; dy: number };
  /** Under the page's own content, not over it. */
  behind: boolean;
  range: PageRange;
}

/** A color or a picture behind everything on the pages. */
export interface Background {
  content: { color: Rgb } | { image: Uint8Array };
  opacity: number;
  /** For a picture: its width as a fraction of the page's width. */
  scale: number;
  range: PageRange;
}

/** What has been added to the pages by this app, and can be changed or taken off again. */
export interface Stamped {
  headerFooter: HeaderFooter | null;
  watermark: Watermark | null;
  background: Background | null;
}
