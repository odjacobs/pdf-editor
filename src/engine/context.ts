/// What the engine lends to the parts of it that are kept in files of their
/// own (the Tier 8 features): the open document, and the engine's ways of
/// changing it and of holding it to its protection.
import type * as MuPDF from "mupdf";
import type { EditKind } from "./security";
import type { DocInfo, PageInfo, SecurityInfo } from "./types";

/** Thrown by an edit's changes to say that nothing was changed: no undo step is made, and the document is not loaded afresh. */
export const UNCHANGED = new Error("Nothing was changed");

export interface EngineContext {
  mupdf: typeof MuPDF;
  /** The open document; throws when there is none. Never keep it, or anything got from it, between calls: an edit, undo or redo loads it afresh. */
  doc(): MuPDF.PDFDocument;
  /**
   * Run a change as a single undo step and give the document's new state.
   * `changesPages` is false for edits that cannot add, remove, reorder or
   * resize pages. `leavesTraces` marks edits whose point is to remove
   * something, which the next save must really remove. The document's
   * protection is checked for changing content; if the change throws, the
   * document is as it was.
   */
  edit(name: string, run: (d: MuPDF.PDFDocument) => void, changesPages?: boolean, leavesTraces?: boolean): DocInfo;
  /** A copy of the document as it is now, loaded afresh, to change or save without touching the open one. Destroy it when done. */
  copy(): MuPDF.PDFDocument;
  /** Another PDF, from bytes; throws PASSWORD_REQUIRED when it needs a password not given. Destroy it when done. */
  openOther(bytes: Uint8Array, password?: string): MuPDF.PDFDocument;
  /** Refuse (throw) what the document's protection does not allow its reader. Taking content out in any form is "copy". */
  checkAllowed(kind: EditKind): void;
  /** Page numbers checked against `count`, sorted, each once; throws on none or one out of range. */
  checkIndices(indices: number[], count: number): number[];
  pageSize(d: MuPDF.PDFDocument, index: number): PageInfo;
  /** A buffer's bytes as a copy of their own; the buffer is destroyed. */
  toBytes(buffer: MuPDF.Buffer): Uint8Array;
  security(): SecurityInfo;
  /** Whether other protection has been set and not yet saved. */
  securityPending(): boolean;
  info(): DocInfo;
}
