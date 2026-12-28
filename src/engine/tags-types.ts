/// Types for accessibility: the tag tree, reading order, alternate text and the accessibility check. Lengths are in points; page geometry is in page space
/// (origin at the page's top-left, y down), as in types.ts.
import type { DocInfo, Rect } from "./types";

/** An element of the structure tree, as the Tags panel shows it. */
export interface TagNode {
  /** Names the element until the next change to the document. */
  id: number;
  /** The type as the file writes it (/S). */
  type: string;
  /** The standard type it stands for, after the document's role map. */
  standardType: string;
  title?: string;
  alt?: string;
  actualText?: string;
  lang?: string;
  /** The pages (from 0) its own content and that of everything under it is on. */
  pages: number[];
  /** The start of its own text; empty when the document may not be copied from. */
  text: string;
  /** How many pieces of page content and objects it holds itself. */
  content: number;
  children: TagNode[];
}

export interface TagTree {
  /** The elements directly under the structure tree root. */
  nodes: TagNode[];
  /** Set when the tree was too large to give whole. */
  truncated: boolean;
}

/** Where on a page an element's content is. */
export interface TagPlace {
  page: number;
  box: Rect;
}

export interface TagProperties {
  type?: string;
  /** An empty string takes the entry away. */
  title?: string;
  alt?: string;
  actualText?: string;
  lang?: string;
}

export interface AccessibilityInfo {
  /** Whether there is a structure tree. */
  tagged: boolean;
  /** The Marked flag: the document says its tags can be relied on. */
  marked: boolean;
  title: string;
  lang: string;
  /** Whether the window's title bar is to show the title instead of the file name. */
  displayTitle: boolean;
}

/** One stretch of a page that a screen reader reads as a unit. */
export interface ReadingRegion {
  id: number;
  type: string;
  standardType: string;
  box: Rect;
  text: string;
}

/** What a region can be made into. */
export type RegionType = "H1" | "H2" | "H3" | "P" | "Figure" | "Table" | "L" | "Artifact";

export interface FigureTag {
  id: number;
  /** The page and place of its content, when it has any that can be located. */
  place: TagPlace | null;
  alt: string;
  actualText: string;
}

export interface AutotagOptions {
  /** Throw away tags the document already has. */
  replace?: boolean;
  /** Set as the document's language. */
  language?: string;
}

export interface AutotagResult {
  info: DocInfo;
  /** How many elements of each kind were made. */
  counts: Record<string, number>;
  figures: number;
}

export type CheckStatus = "passed" | "failed" | "manual";
export type CheckFix = "autotag" | "marked" | "title" | "language" | "tabs" | "alt";

export interface CheckItem {
  /** From 0. */
  page?: number;
  /** The element concerned. */
  id?: number;
  text: string;
}

export interface CheckResult {
  id: string;
  category: string;
  title: string;
  status: CheckStatus;
  detail: string;
  items: CheckItem[];
  fix?: CheckFix;
}

export interface CheckReport {
  results: CheckResult[];
  passed: number;
  failed: number;
  manual: number;
}

/** What the engine does for accessibility: the tag tree, reading order, alternate text and the accessibility check. */
export interface TagsApi {
  accessibilityInfo(): AccessibilityInfo;
  tagTree(): TagTree;
  /** Boxes around an element's content, one for each page it is on. */
  tagPlaces(id: number): TagPlace[];
  setTagProperties(id: number, properties: TagProperties): DocInfo;
  /** Put an element at `index` among the elements under `parent` (0 for the root). */
  moveTag(id: number, parent: number, index: number): DocInfo;
  /** Take an element and all under it out of the tree; its page content becomes an artifact, or is left untagged. */
  deleteTag(id: number, content: "artifact" | "untagged"): DocInfo;
  setAccessibilityProperties(properties: { title?: string; lang?: string; displayTitle?: boolean; marked?: boolean }): DocInfo;
  /** Set every page to tab through its annotations in the order of the tags. */
  setTabsToStructure(): DocInfo;
  autotag(options?: AutotagOptions): AutotagResult;
  readingOrder(page: number): ReadingRegion[];
  /** Read a region of a page earlier (-1) or later (1). */
  moveRegion(page: number, id: number, by: -1 | 1): DocInfo;
  setRegionType(id: number, type: RegionType): DocInfo;
  figures(): FigureTag[];
  accessibilityCheck(): CheckReport;
}
