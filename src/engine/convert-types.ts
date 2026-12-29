/// Types for making other kinds of file from a document and documents from
/// other kinds of file: pictures, text, Word, Excel and PowerPoint; reading
/// the text of scanned pages; making a file smaller; and the archival and
/// printing standards PDF/A and PDF/X. Lengths are in points.
import type { PageSize } from "./organize-types";
import type { Rect } from "./types";

// ---- Pictures --------------------------------------------------------------

export interface ImageExport {
  format: "png" | "jpeg";
  /** Pixels per inch of the page. */
  dpi: number;
  /** For JPEG, 1 (smallest) to 100 (best). */
  quality?: number;
  /** In shades of gray. */
  gray?: boolean;
  /** PNG only: leave the paper out, so that only what is drawn on the page shows. */
  transparent?: boolean;
  /** Leave comments and form fields out of the picture. */
  contentOnly?: boolean;
}

/**
 * A picture to make a page of: PNG, JPEG, GIF, BMP, TIFF or JPEG 2000. A TIFF
 * with several pictures gives a page for each. A picture whose file says it
 * is to be turned or mirrored to be seen upright (EXIF's orientation, as a
 * camera or phone held on its side writes) is put on its page that way.
 */
export interface SourceImage {
  bytes: Uint8Array;
}

export interface FromImages {
  /**
   * "image": each page is the size of its picture, at the picture's own
   * resolution (or `dpi` when it states none). Otherwise every page is this
   * size, turned on its side for a picture wider than tall when `turn` is set.
   */
  page: "image" | PageSize;
  turn?: boolean;
  /** Space left around the picture on a page of a set size. */
  margin?: number;
  /** The resolution taken for a picture that states none; 96 when absent. */
  dpi?: number;
}

// ---- Text and Office files -------------------------------------------------

export interface TextExport {
  /** What goes between pages: a form feed, a line naming the page, or nothing. */
  between: "formFeed" | "heading" | "nothing";
  /** "\r\n" for the line endings Windows programs expect; "\n" when absent. */
  newline?: "\n" | "\r\n";
}

/** A run of text set one way. */
export interface StyledRun {
  text: string;
  /** The family's plain name, without "Bold" and the like: "Arial", "Times New Roman". */
  font: string;
  /** In points. */
  size: number;
  bold: boolean;
  italic: boolean;
  /** 0xRRGGBB. */
  color: number;
  /** Raised or lowered, as footnote marks and chemical formulas are. */
  shift?: "super" | "sub";
  /** Where a link on the text leads: an address, or "#" and a page number for a place in the document. */
  link?: string;
}

/** A paragraph as found on a page: its lines joined, hyphens at line ends mended. */
export interface Paragraph {
  kind: "paragraph";
  box: Rect;
  runs: StyledRun[];
  align: "left" | "center" | "right" | "justify";
  /** 1 to 3 for a heading, judged by the size of its type beside the body's. */
  heading?: 1 | 2 | 3;
  /** For an item of a list: its bullet or number as written, taken off the text. */
  marker?: string;
  /** How far the paragraph starts from the left edge of the text on its page, and how much further its first line does. */
  indent: number;
  firstLine: number;
  /** Space above it, measured from the block before. */
  before: number;
  /** The distance from one line to the next, as a multiple of the type size; absent for a single line. */
  leading?: number;
}

/** A table as found on a page: a grid whose cells may span several rows or columns. */
export interface Table {
  kind: "table";
  box: Rect;
  /** Widths of the columns and heights of the rows. */
  columns: number[];
  rows: number[];
  cells: TableCell[];
  /** Whether lines are drawn around its cells. */
  ruled: boolean;
}

export interface TableCell {
  row: number;
  column: number;
  rowSpan: number;
  columnSpan: number;
  paragraphs: Paragraph[];
  /** 0xRRGGBB of the cell's background, when it has one. */
  fill?: number;
}

/** A picture on a page, as a PNG or JPEG file. */
export interface Picture {
  kind: "picture";
  box: Rect;
  format: "png" | "jpeg";
  bytes: Uint8Array;
}

export type Block = Paragraph | Table | Picture;

/** What a page holds, in reading order. */
export interface PageLayout {
  width: number;
  height: number;
  /** The edges of the text: what a word processor would have as the page's margins. */
  margins: { left: number; top: number; right: number; bottom: number };
  blocks: Block[];
  /** Text repeated at the top or bottom of the pages (running heads, page numbers), kept out of `blocks`. */
  header: Paragraph[];
  footer: Paragraph[];
}

export interface WordExport {
  /**
   * "flow": text that runs on from page to page and can be edited freely,
   * the layout kept as near as a word processor's own means allow. "exact":
   * each piece in a frame where it stood on the page, which looks the same
   * but is awkward to edit.
   */
  layout: "flow" | "exact";
  /** Leave pictures out. */
  noPictures?: boolean;
  /** Put running heads and page numbers in the document's header and footer; otherwise they are left out. */
  headers?: boolean;
}

export interface ExcelExport {
  /** "tables": a sheet for each table found. "pages": a sheet for each page, everything on it laid into a grid. */
  sheets: "tables" | "pages";
  /** Cells that read as numbers, dates or percentages are made such; otherwise all are text. */
  typed?: boolean;
  /** A point for the decimal mark, or a comma, when reading numbers; told from the numbers themselves when absent. */
  decimal?: "." | ",";
}

export interface PowerPointExport {
  /** "editable": text in text boxes and pictures as pictures. "pictures": each slide is a picture of its page. */
  slides: "editable" | "pictures";
  /** For "pictures": pixels per inch. */
  dpi?: number;
}

// ---- Reading scanned pages -------------------------------------------------

/** A word read from a picture of a page. */
export interface OcrWord {
  text: string;
  /** In the page's space. */
  box: Rect;
  /** The line the word stands on, bottom of its plain letters, as two points left to right; lets a tilted line be followed. */
  baseline: [number, number, number, number];
  /** 0 to 100. */
  confidence: number;
}

export interface OcrLine {
  words: OcrWord[];
  /** The height of the line's letters, in points. */
  size: number;
}

/** What was read on one page. */
export interface OcrPage {
  page: number;
  lines: OcrLine[];
}

/** A page as it is given to the reader: a gray picture and how it sits on the page. */
export interface OcrInput {
  page: number;
  /** One byte for each pixel, row by row. */
  pixels: Uint8Array;
  width: number;
  height: number;
  /** Pixels per inch the picture was drawn at. */
  dpi: number;
}

export interface OcrPlan {
  /** Pages with no text of their own, or none but under a picture that covers the page. */
  pages: number[];
  /** Pages left out because they already have text that can be selected. */
  withText: number[];
}

/** A language the reader knows, by its three-letter name as Tesseract has it ("eng", "deu", "chi_sim"). */
export type OcrLanguage = string;

// ---- Making a file smaller -------------------------------------------------

export interface OptimizeOptions {
  /** Pictures with more pixels per inch than `above`, as they are placed on their pages, are brought down to `to`. */
  downsample?: { above: number; to: number };
  /** Store photographs as JPEG of this quality (1 to 100) where that is smaller. Pictures with few colors are left as they are. */
  jpegQuality?: number;
  /** Bring black-and-white pictures down too, to this many pixels per inch. */
  bitonalTo?: number;
  /**
   * Store scanned pages for what they hold: black print on white paper in
   * black and white at its full detail, and pages with shades of gray in
   * gray. Pages with color on them are treated as any other picture.
   */
  scans?: boolean;
  /** Keep of each font only the characters the document uses. */
  subsetFonts?: boolean;
  /** Take out what nothing refers to, and store one copy of what is there twice. */
  removeUnused?: boolean;
  /** Take out the pictures of pages kept for showing a list of them, comments' and fields' private data from other programs, and the like. */
  discard?: {
    thumbnails?: boolean;
    /** Data programs keep for themselves (PieceInfo), such as Illustrator's and Photoshop's editing data. */
    privateData?: boolean;
    metadata?: boolean;
    /** The tags that give the reading order to screen readers. Not asked for by default. */
    tags?: boolean;
    bookmarks?: boolean;
    attachments?: boolean;
    /** Scripts that run in the reader. */
    scripts?: boolean;
    /** Other versions of a picture for printing or screens (alternates). */
    alternateImages?: boolean;
  };
  /** Draw form fields and comments into their pages, where they can no longer be changed. */
  flatten?: { forms?: boolean; comments?: boolean };
}

/**
 * What each kind of content takes up in the file, in bytes. The data of
 * pictures, fonts and the like is counted exactly; the small entries that
 * describe them are estimated, since most files pack those together.
 */
export interface SpaceUsed {
  total: number;
  images: number;
  fonts: number;
  /** The pages' own drawing instructions. */
  content: number;
  /** Form fields and comments. */
  annotations: number;
  /** Bookmarks, tags, named places and other structure. */
  structure: number;
  attachments: number;
  metadata: number;
  /** The index of the file, and space no longer used. */
  overhead: number;
}

export interface OptimizeResult {
  bytes: Uint8Array;
  before: SpaceUsed;
  after: SpaceUsed;
  /** How many pictures were made smaller, and how many fonts were cut down. */
  images: number;
  fonts: number;
}

// ---- Standards -------------------------------------------------------------

/**
 * The standards a document can be checked against and converted to. PDF/X-4
 * is not among them: it needs the printing condition's color profile inside
 * the file, and those profiles are not this app's to give away.
 */
export type Standard = "PDF/A-1b" | "PDF/A-2b" | "PDF/A-2u" | "PDF/A-3b" | "PDF/X-1a" | "PDF/X-3";

/** Something in a document that a standard does not allow. */
export interface StandardProblem {
  /** A short fixed name for the kind of problem, such as "font-not-embedded". */
  rule: string;
  /** In words, for the user. */
  message: string;
  /** The pages it is on (zero-based), when it belongs to pages; at most the first few. */
  pages?: number[];
  /** How many times it occurs. */
  count: number;
  /** Whether converting can put it right; and if it can, what is lost in doing so, when anything is. */
  fixable: boolean;
  loss?: string;
}

/**
 * What a check found. The check covers what most often keeps a document from
 * meeting a standard: fonts, color, transparency, scripts, attachments,
 * comments, how the file says what it is. It is not the whole of a standard:
 * a file that passes here should still be put through the validator of
 * whoever asks for it.
 */
export interface StandardReport {
  standard: Standard;
  /** The standard the document says it meets, if any. */
  claimed: Standard | null;
  /** Nothing was found against it. */
  conforms: boolean;
  problems: StandardProblem[];
}

export interface StandardOptions {
  standard: Standard;
  /**
   * PDF/X: the printing condition the document is made for, by its
   * registered name. FOGRA39 when not given. PDF/A always says sRGB.
   */
  intent?: "FOGRA39" | "GRACoL2006" | "SWOP2006" | "JapanColor2001";
  /** PDF/X: how far the ink runs past the edge of the trimmed page, set on pages that do not say. */
  bleed?: number;
  /** Convert even where something is lost in doing so (see StandardProblem.loss); otherwise such a problem stops the conversion. */
  allowLoss?: boolean;
}

export interface StandardResult {
  /** The converted document; absent when problems that cannot be fixed, or may not be, remain. */
  bytes?: Uint8Array;
  /** What was put right. */
  fixed: StandardProblem[];
  /** What still stands in the way. */
  remaining: StandardProblem[];
}

// ---- The engine's part -----------------------------------------------------

export interface ConvertApi {
  /** A picture of a page, as a file. */
  exportImage(page: number, options: ImageExport): Uint8Array;
  /** The pictures placed on a page, each as it is stored, at its own size. */
  pagePictures(page: number): Picture[];
  /** The text of pages, in reading order. */
  exportText(pages: number[], options: TextExport): string;
  /** What a page holds, as a word processor would need it. */
  pageLayout(page: number): PageLayout;
  exportWord(pages: number[], options: WordExport): Uint8Array;
  exportExcel(pages: number[], options: ExcelExport): Uint8Array;
  exportPowerPoint(pages: number[], options: PowerPointExport): Uint8Array;
  /** A new PDF with a page for each picture. Needs no document open, and leaves the open one alone. */
  pdfFromImages(images: SourceImage[], options: FromImages): Uint8Array;

  /** Which pages want reading. */
  ocrPlan(pages: number[]): OcrPlan;
  /** A page drawn for the reader. */
  ocrInput(page: number, dpi: number): OcrInput;
  /** Put what was read on the pages as text that cannot be seen but can be found, selected and copied. One step to undo. */
  applyOcr(pages: OcrPage[]): import("./types").DocInfo;

  spaceUsed(): SpaceUsed;
  /** The document as it stands, made smaller; the open document is unchanged. */
  optimize(options: OptimizeOptions): OptimizeResult;

  checkStandard(standard: Standard): StandardReport;
  /** The document as it stands, made to meet a standard; the open document is unchanged. */
  convertToStandard(options: StandardOptions): StandardResult;
}
