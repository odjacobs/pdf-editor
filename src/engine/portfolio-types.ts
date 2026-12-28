/// Types for portfolios: a PDF that is a collection of files (ISO 32000-1,
/// 12.3.5 and 7.11.6, with the folders of Adobe's extension level 3).
import type { DocInfo } from "./types";

/**
 * What a column of the list holds. The first three are kept with each file as
 * values of its own; the rest are facts about the file, read from its file
 * specification and embedded file.
 */
export type PortfolioFieldKind = "text" | "date" | "number" | "fileName" | "description" | "size" | "created" | "modified" | "compressedSize";

/** A column of the list, as the collection's schema describes it. */
export interface PortfolioField {
  /** The field's name in the document, under which each file keeps its value. */
  key: string;
  /** The heading shown. */
  name: string;
  kind: PortfolioFieldKind;
  visible: boolean;
  /** Whether a reader should offer to change the value. */
  editable: boolean;
}

/** A column as the columns dialog sends it: a new one has no key yet. */
export type PortfolioFieldSpec = Omit<PortfolioField, "key"> & { key?: string };

export interface PortfolioSort {
  key: string;
  ascending: boolean;
}

/** How the list is first shown: as rows with columns, as tiles, or not at all until asked for. */
export type PortfolioView = "details" | "tiles" | "hidden";

/** A file's value for a column of its own. A date is ISO 8601. */
export interface PortfolioValue {
  value: string | number;
  /** Shown before the value and left out when sorting, such as "Re: ". */
  prefix?: string;
}

export interface PortfolioFile {
  /** Stands for the file until the next change to the document: list again after one. */
  id: string;
  name: string;
  /** The folder it is in, by id; null for the top level. */
  folder: number | null;
  description: string;
  /** In bytes, as the document states it; null when it does not say. */
  size: number | null;
  /** The length of the data as stored. */
  compressedSize: number | null;
  /** ISO 8601, or null when missing or unreadable. */
  created: string | null;
  modified: string | null;
  mimeType: string | null;
  /** Values for the text, date and number columns, by field key. */
  values: Record<string, PortfolioValue>;
  hasThumbnail: boolean;
}

export interface PortfolioFolder {
  id: number;
  name: string;
  /** The folder it is in, by id; null for the top level. */
  parent: number | null;
  description: string;
  created: string | null;
  modified: string | null;
}

export interface PortfolioInfo {
  isPortfolio: boolean;
  /** In the order shown. A document with no schema of its own is given the usual columns. */
  schema: PortfolioField[];
  sort: PortfolioSort[];
  view: PortfolioView;
  /** The id of the file to show first; null to show the document itself. */
  initial: string | null;
  /** Each folder comes after the one it is in. */
  folders: PortfolioFolder[];
  files: PortfolioFile[];
}

/** A file to put in a portfolio. */
export interface PortfolioNewFile {
  name: string;
  bytes: Uint8Array;
  mimeType?: string;
  /** ISO 8601. */
  modified?: string;
}

/** What to change about a file; anything left out stays as it was. */
export interface PortfolioDetails {
  description?: string;
  /** By field key; null takes the value away. A date is ISO 8601. */
  values?: Record<string, string | number | null>;
}

/** What the engine does for portfolios: a PDF that is a collection of files. */
export interface PortfolioApi {
  /** The files, folders and columns of the open document, whether or not it is a portfolio. */
  portfolio(): PortfolioInfo;
  /** The contents of the files given, in the order given. */
  portfolioFileBytes(ids: string[]): Uint8Array[];
  /** A file's own small picture as a PNG, or null when it has none that can be drawn. */
  portfolioThumbnail(id: string): Uint8Array | null;
  portfolioAddFiles(files: PortfolioNewFile[], folder: number | null): DocInfo;
  /** Take out files and folders; a folder goes with everything in it. */
  portfolioRemove(files: string[], folders?: number[]): DocInfo;
  portfolioRenameFile(id: string, name: string): DocInfo;
  portfolioSetDetails(id: string, details: PortfolioDetails): DocInfo;
  portfolioReplaceFile(id: string, content: Omit<PortfolioNewFile, "name">): DocInfo;
  portfolioAddFolder(name: string, parent: number | null): DocInfo;
  portfolioRenameFolder(id: number, name: string): DocInfo;
  portfolioMove(files: string[], folders: number[], to: number | null): DocInfo;
  /**
   * The columns, in the order to show them. A column left out is removed, with
   * every file's value for it. A sort and a view given are set in the same step.
   */
  portfolioSetSchema(fields: PortfolioFieldSpec[], sort?: PortfolioSort[], view?: PortfolioView): DocInfo;
  portfolioSetSort(sort: PortfolioSort[]): DocInfo;
  portfolioSetView(view: PortfolioView): DocInfo;
  portfolioSetInitial(id: string | null): DocInfo;
  /** A new portfolio of the files given, with a cover page that lists them. The open document, if any, is left alone. */
  portfolioCreate(files: PortfolioNewFile[], title?: string): Uint8Array;
  /** Make the open PDF, with its attachments, a portfolio. */
  portfolioMake(): DocInfo;
  /** Make the open portfolio an ordinary PDF with attachments. */
  portfolioUnmake(): DocInfo;
}
