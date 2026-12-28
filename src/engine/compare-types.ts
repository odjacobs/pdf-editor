/// Types for comparing two versions of a document. Lengths are in points; page geometry is in page space
/// (origin at the page's top-left, y down), as in types.ts.
import type { Point, Quad } from "./types";

/** How something differs, from the older version to the newer. "changed" is for what has no words: pictures, comments, page sizes. */
export type CompareKind = "replaced" | "inserted" | "deleted" | "moved" | "changed";
/** What it is that differs. */
export type CompareWhat = "text" | "graphics" | "comment" | "field" | "page";

export interface CompareChange {
  id: number;
  kind: CompareKind;
  what: CompareWhat;
  /** The page of the older version it is on, or is opposite to; null when there is none. */
  oldPage: number | null;
  newPage: number | null;
  /** Where it is on those pages; empty where there is nothing there to mark. */
  oldQuads: Quad[];
  newQuads: Quad[];
  /** For words that are only on the other side: where they would have been. */
  oldAt: Point | null;
  newAt: Point | null;
  /** The words, or for other things a short account of them. */
  oldText: string;
  newText: string;
}

export interface CompareOptions {
  /** Which version the open document is; the file it is compared with is the other. */
  openIs: "old" | "new";
  /** Words and whole pages only, or also pictures, drawings, comments, form values and page sizes. */
  content: "text" | "all";
  /** The pages to compare, counted from 0; all of them when left out. */
  openPages?: number[];
  otherPages?: number[];
}

export interface CompareSession {
  openPageCount: number;
  otherPageCount: number;
}

export interface CompareProgress {
  /** Pieces of work done and in all. The number in all can change once the pages have been lined up. */
  done: number;
  total: number;
  finished: boolean;
  /** Differences found so far. */
  changes: number;
}

/** What reading a page gives: its lines of text and, for a page with next to no words, how it looks very small. */
export interface ComparePageRead {
  text: string;
  look: Uint8Array | null;
}

/** A page of the older version and the page of the newer one it is held against; null where a page has no counterpart. */
export interface ComparePair {
  old: number | null;
  new: number | null;
}

export interface CompareResult {
  options: CompareOptions;
  /** In document order; empty until the pages have been read and lined up. */
  pairs: ComparePair[];
  changes: CompareChange[];
  /** How many of `pairs` have been compared; all of them unless the comparison was stopped. */
  compared: number;
  complete: boolean;
}

/** A page drawn as RGBA pixels, row by row. */
export interface ComparePicture {
  width: number;
  height: number;
  pixels: ArrayBuffer;
}

/** What the engine does for comparing two versions of a document. */
export interface CompareApi {
  /**
   * Take in the other file and get ready to compare it with the open
   * document. It is held until compareRelease or the next compareStart.
   * Throws PASSWORD_REQUIRED when the file needs a password not given.
   */
  compareStart(other: Uint8Array, options: CompareOptions, password?: string): CompareSession;
  /** Start over with the file already held, under other options. */
  compareRestart(options: CompareOptions): CompareSession;
  /**
   * Read `count` of the pages to be compared of one version, starting with
   * the one at `from` among them. Nothing is kept: this is for spreading the
   * reading over several engines, whose results go to compareTake.
   */
  compareRead(side: "old" | "new", from: number, count: number): ComparePageRead[];
  /** Take in the reading of all the pages of one version, done elsewhere. */
  compareTake(side: "old" | "new", reads: ComparePageRead[]): void;
  /** Do up to `count` more pieces of work (reading a page, or comparing a pair of pages). */
  compareStep(count: number): CompareProgress;
  /** What has been found. */
  compareResult(): CompareResult;
  /** A page of the open document or of the other file, drawn at `scale` pixels per point. */
  comparePicture(of: "open" | "other", page: number, scale: number): ComparePicture;
  /** A new PDF: a summary, then the pages that differ with the differences marked. */
  compareReport(names: { open: string; other: string }): Uint8Array;
  /** Let go of the other file. */
  compareRelease(): void;
}
