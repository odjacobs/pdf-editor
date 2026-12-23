/// What the calls for editing a page's own content take and return: its
/// text, pictures and drawings, its links, and the document's bookmarks.
///
/// Geometry is in page space, as everywhere (see types.ts): PDF points from
/// the top-left corner of the page as shown, y down, after rotation.
import type { Point, Quad, Rect, Rgb } from "./types";

/** A change to the look of text. What is left out stays as it was. */
export interface TextFormat {
  family?: "sans" | "serif" | "mono";
  bold?: boolean;
  italic?: boolean;
  /** In points. */
  size?: number;
  color?: Rgb;
}

/** Where new text goes on a page. */
export interface TextBox {
  /** The top-left corner of the first line. */
  at: Point;
  /** Lines are wrapped to this width in points; null for one line per line of the text given. */
  width: number | null;
  /** Distance between baselines as a multiple of the size; 1.2 when left out. */
  leading?: number;
  align?: "left" | "center" | "right";
}

/** What replacing text through the document did. */
export interface ReplaceResult {
  replaced: number;
  /**
   * Places that were found and left alone, with the reason in words for the
   * user: text that runs over a line end, or a font with none of the new
   * characters.
   */
  skipped: { page: number; match: string; reason: string }[];
}

/**
 * A matrix [a, b, c, d, e, f] in page space: a point (x, y) goes to
 * (a x + c y + e, b x + d y + f).
 */
export type Matrix = [number, number, number, number, number, number];

/**
 * Something the page's content draws that can be picked up on its own: a
 * picture, a drawing (one or more shapes painted together), or a group (a
 * form drawn as one thing). Text is not among them; see getParagraphs.
 */
export interface PageObject {
  /** Its place in the order of drawing, from 0. Later ones are drawn over earlier ones. */
  id: number;
  kind: "image" | "path" | "group";
  /** The smallest upright rectangle around what is drawn (after clipping to the page). */
  bounds: Rect;
  /** Its own box, tilted when it is: for a picture, the corners of the picture. */
  quad: Quad;
  /** For a picture: its size in pixels. */
  pixels?: { width: number; height: number };
  /**
   * A mark of what the object was when listed. The editing calls refuse an
   * object whose mark no longer fits the page, so a stale list cannot change
   * the wrong thing.
   */
  key: string;
  /**
   * False when the object can be seen but not changed alone: it is drawn
   * inside a group, or by content this editor cannot follow.
   */
  editable: boolean;
}

/** How much to cut from each edge of a picture, each as a fraction (0 to 1) of its width or height. */
export interface ImageCrop {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Where a link or bookmark leads: a place in the document or an address outside it. */
export interface LinkTarget {
  /** Zero-based page; null for an address. */
  page: number | null;
  /** The spot on that page to show at the top-left; null to show the page as the reader has it. */
  at: Point | null;
  /** A web or other address; null for a page. */
  uri: string | null;
}

/** A link as listed for editing. */
export interface EditableLink extends LinkTarget {
  /** Its place among the page's links, from 0, in the order links() gives them. */
  id: number;
  bounds: Rect;
}

/** A bookmark's place in the tree: the index at each level from the top, such as [2, 0]. */
export type BookmarkPath = number[];

export interface BookmarkPatch {
  title?: string;
  target?: LinkTarget;
  /** Whether its children are shown when the document opens. */
  open?: boolean;
}
