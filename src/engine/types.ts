import type { AttachmentInfo, LayerInfo } from "./extras";
import type { DocumentProperties, OutlineNode, PageLink } from "./navigation";
import type { FieldFormat, FieldProposal, FieldProps, FieldSummary, FormDataFormat, FormField, FormImportResult, NewField, TabOrder } from "./form-types";
import type { HiddenItem, HiddenKind, NewRedactMark, PreparedSignature, RedactHit, RedactLook, RedactMark, RedactPattern, RedactResult, SecurityInfo, SecuritySettings, SignRequest, SignatureInfo } from "./protect-types";
import type { BookmarkPatch, BookmarkPath, EditableLink, ImageCrop, LinkTarget, Matrix, PageObject, ReplaceResult, TextBox } from "./edit-types";
import type { Background, HeaderFooter, LabelRange, Margins, PageBoxes, PageSize, SplitBy, SplitPart, Stamped, Watermark } from "./organize-types";
import type { RandomAccess } from "./revisions";
import type { OcrInput } from "./convert-types";
import type { PageArea } from "./collate";
import type { PageTilt, Tilt } from "./deskew";
import type { PageHits, SearchOptions } from "./search";

export type { AttachmentInfo, DocumentProperties, LayerInfo, OutlineNode, PageHits, PageLink, SearchOptions };
export type { SearchHit } from "./search";
export type * from "./organize-types";
export type * from "./edit-types";
export type * from "./form-types";
export type * from "./protect-types";
export type * from "./convert-types";
export type * from "./compare-types";
export type * from "./tags-types";
export type * from "./preflight-types";
export type * from "./actions-types";
export type * from "./scripts-types";
export type * from "./portfolio-types";
export type * from "./media-types";
export type * from "./model3d-types";
export { INVALID_VALUE } from "./form-types";

/** Page size in PDF points (1/72 inch), after the page's rotation is applied. */
export interface PageInfo {
  width: number;
  height: number;
}

export interface DocInfo {
  pages: PageInfo[];
  title?: string;
  canUndo: boolean;
  canRedo: boolean;
  /** True when the document differs from what was last opened or saved. */
  dirty: boolean;
  /**
   * The edits made so far, each with an id that is never reused, and how
   * many of them are in effect (the rest have been undone). Lets other
   * engines that only draw keep up with the one that edits.
   */
  history: { ids: number[]; position: number };
}

/** Geometry is in page space: PDF points, origin at the page's top-left, y down. */
export type Point = [number, number];
/** [left, top, right, bottom] */
export type Rect = [number, number, number, number];
/** Corner points: upper-left, upper-right, lower-left, lower-right (x, y each). */
export type Quad = [number, number, number, number, number, number, number, number];
/** Red, green, blue, each 0 to 1. */
export type Rgb = [number, number, number];

export type MarkupType = "Highlight" | "Underline" | "StrikeOut" | "Squiggly";

/** The standard rubber stamps. */
export type StampName =
  | "Approved"
  | "Draft"
  | "Confidential"
  | "Final"
  | "NotApproved"
  | "ForComment"
  | "Void"
  | "Expired"
  | "Sold"
  | "TopSecret"
  | "AsIs"
  | "Departmental"
  | "Experimental"
  | "ForPublicRelease"
  | "NotForPublicRelease";

export type MeasureKind = "distance" | "perimeter" | "area";

/** The scale of a drawing: how many points on the page stand for one `unit`, such as "mm". */
export interface MeasureScale {
  pointsPerUnit: number;
  unit: string;
}

/** What is needed to create each kind of annotation. */
export type AnnotSpec =
  | { type: MarkupType; quads: Quad[]; color: Rgb }
  | { type: "Ink"; strokes: Point[][]; color: Rgb; width: number }
  | { type: "Square" | "Circle"; rect: Rect; color: Rgb; width: number }
  | { type: "Line"; from: Point; to: Point; color: Rgb; width: number; arrow: boolean }
  | { type: "FreeText"; rect: Rect; text: string; color: Rgb; fontSize: number }
  | { type: "Text"; at: Point; text: string; color: Rgb }
  /** A picture placed on the page, such as a scanned signature (PNG or JPEG bytes). */
  | { type: "Stamp"; rect: Rect; image: Uint8Array }
  /**
   * A shape or path through `points`. `cloudy` gives a Polygon the scalloped
   * border of a revision cloud. The `fill` of a PolyLine is kept but does not
   * show: PDF uses it only for line endings.
   */
  | { type: "Polygon" | "PolyLine"; points: Point[]; color: Rgb; width: number; fill?: Rgb | null; cloudy?: boolean }
  /** A text box with a line to an arrow at `tip`, bending at `knee` or straight without one. */
  | { type: "Callout"; rect: Rect; tip: Point; knee?: Point; text: string; color: Rgb; fontSize: number }
  /** Text to insert at `at`, which the mark's tip points to. */
  | { type: "Caret"; at: Point; text: string; color: Rgb }
  /** Text to put in place of what `quads` cover: a StrikeOut and a Caret, which are deleted together. */
  | { type: "Replace"; quads: Quad[]; text: string; color: Rgb }
  /** A standard stamp, drawn as large as fits in `rect` at its own proportions (3.8 to 1). */
  | { type: "NamedStamp"; rect: Rect; name: StampName }
  /** A file pinned to the page, shown as an icon with its top-left corner at `at`. */
  | { type: "FileAttachment"; at: Point; name: string; bytes: Uint8Array; description?: string }
  /**
   * A measurement, with its value as contents (see measure). A distance has
   * exactly two points, and its value is written along the line; the others
   * show only their outline.
   */
  | { type: "Measure"; kind: MeasureKind; points: Point[]; color: Rgb; width: number; scale: MeasureScale };

export interface AnnotInfo {
  /** Stable for the life of the annotation, including across undo and redo. */
  id: number;
  type: string;
  bounds: Rect;
  contents: string;
  color: Rgb | null;
  /** False for text markup, which is tied to the text it covers, and for marks grouped with some. */
  movable: boolean;
  /** True when `contents` is the annotation's visible or pop-up text. */
  hasText: boolean;
  resizable: boolean;
  /** Resizing should scale width and height together (drawings, pictures). */
  keepAspect: boolean;
  /** Who wrote it; empty when it does not say. */
  author: string;
  subject: string;
  /** 0 (invisible) to 1. */
  opacity: number;
  /** In points; null for kinds that have no border or line. */
  borderWidth: number | null;
  /** ISO 8601, or null when missing or unreadable. */
  created: string | null;
  modified: string | null;
  /** Id of the annotation on the same page that this one replies to or is grouped with. */
  replyTo: number | null;
  /** What the annotation is meant as, where its type alone does not say (the PDF's /IT): "FreeTextCallout", "PolygonCloud", "Replace", "LineDimension"; null when the file gives none. */
  intent: string | null;
  /** The colour inside a shape or behind a text box; null for none. */
  fill: Rgb | null;
}

/** An answer to a comment, or to another answer to it. */
export interface ReplyInfo {
  id: number;
  author: string;
  text: string;
  created: string | null;
  modified: string | null;
}

/** An annotation as the review panel lists it. */
export interface CommentInfo extends AnnotInfo {
  /** Every reply to it at any depth, oldest first. */
  replies: ReplyInfo[];
}

export interface PageComments {
  /** Zero-based. */
  page: number;
  comments: CommentInfo[];
}

export type FieldKind = "text" | "checkbox" | "radio" | "combo" | "list" | "other";

/** One form field widget on a page. */
export interface FieldInfo {
  id: number;
  name: string;
  kind: FieldKind;
  bounds: Rect;
  value: string;
  /** For checkboxes and radio buttons: whether this one is checked. */
  on: boolean;
  readOnly: boolean;
  multiline: boolean;
  password: boolean;
  /** 0 means no limit. */
  maxLength: number;
  options: string[];
  /** A combo box that takes text of one's own as well as its options. */
  editable?: boolean;
}

export interface AnnotPatch {
  text?: string;
  color?: Rgb;
  /** 0 (invisible) to 1. */
  opacity?: number;
  /** In points; an error for kinds whose AnnotInfo has a null borderWidth. */
  borderWidth?: number;
  author?: string;
  subject?: string;
  /** Null for none; a colour is an error for kinds that cannot be filled. */
  fill?: Rgb | null;
}

export interface TextSelection {
  /** One quad per line of selected text. */
  quads: Quad[];
  text: string;
}

/** The look of a run of page text, as closely as the engine can tell. */
export interface TextStyle {
  family: "sans" | "serif" | "mono";
  bold: boolean;
  italic: boolean;
  /** In points. */
  size: number;
  color: Rgb;
}

/** A stretch of a line set in one style. */
export interface TextRun {
  text: string;
  style: TextStyle;
}

/** One line of text in the page's own content. */
export interface TextLine {
  /** The smallest upright rectangle around the line. */
  bounds: Rect;
  /** The line's own box, which is tilted when the text is. */
  quad: Quad;
  /** Where the line's baseline starts. */
  origin: Point;
  /** Direction of the baseline in degrees, clockwise on screen; 0 is ordinary text. */
  angle: number;
  text: string;
  runs: TextRun[];
}

/** Consecutive lines that read as one paragraph, with their text joined. */
export interface TextParagraph extends TextLine {
  lineCount: number;
}

/** New text for part of a line, in the style of one of the line's runs. */
export interface TextPart {
  text: string;
  /** Index into the line's runs. */
  run: number;
  /** Changes to that run's look for this part. */
  format?: import("./edit-types").TextFormat;
}

export interface RenderResult {
  width: number;
  height: number;
  /** Where in the whole page's picture this one's top-left corner is. */
  left: number;
  top: number;
  /** Opaque RGBA, width * height * 4 bytes. Absent when `bitmap` is given. */
  pixels?: ArrayBuffer;
  /** The same picture ready to draw, which the engine's worker makes where the browser can. */
  bitmap?: ImageBitmap;
}

/**
 * What to write to disk for a save. Small documents come back whole. For a
 * large one that was opened from disk, only what follows the original file's
 * bytes comes back: `tail` goes at `offset`, and the file ends after it.
 */
export interface SaveResult {
  bytes?: Uint8Array;
  append?: { offset: number; tail: Uint8Array };
  /**
   * Whether the engine has to be given the file again once it is written
   * (see rebase): "same" after adding to it, "replaced" after rewriting it.
   */
  reread: "none" | "same" | "replaced";
  info: DocInfo;
}

export interface SaveOptions {
  /** Rewrite the whole file as compactly as possible, even where adding to it would do. This makes any signatures in it invalid. */
  optimize?: boolean;
}

/**
 * Where a document's bytes come from: memory, a file picked in the browser
 * (read piece by piece as needed when it is large), or anything else that
 * can be read at a position.
 */
/** A file served over HTTP, any part of it: `url` with `from` and `to` (end not included) added to its query. */
export interface RemoteFile {
  url: string;
  size: number;
  /** After a save that only added to the file: its bytes before this offset are as they were, so what was read of them still holds. */
  sameUntil?: number;
  /** Blocks to read before anything else, by number (see blocksRead). */
  first?: number[];
}

export type DocSource = Uint8Array | Blob | RemoteFile | RandomAccess;

/**
 * Everything the UI can ask of the PDF engine. The UI only ever talks to this
 * interface (through EngineClient), so the engine behind it can be swapped.
 * Page indices are zero-based. Methods that edit the document return the new
 * DocInfo, and every edit is one undo step.
 */
/** The parts of making and converting files that are built so far. */
type Converting = import("./convert-types").ConvertApi;
/** The Tier 8 features, each described in a file of its own. */
type Advanced = import("./compare-types").CompareApi & import("./tags-types").TagsApi & import("./preflight-types").PreflightApi & import("./actions-types").ActionsApi & import("./scripts-types").ScriptsApi & import("./portfolio-types").PortfolioApi & import("./media-types").MediaApi & import("./model3d-types").Model3dApi;
export interface EngineApi extends Converting, Advanced {
  /** `measure` false skips finding the page sizes (the result's `pages` is then empty): for engines that only draw. */
  open(source: DocSource, password?: string, measure?: boolean): DocInfo;
  close(): void;
  /**
   * Read the open document from a new copy of its file from now on. The copy
   * must start with the same bytes the document was opened from, as the file
   * does after a save that only added to it; or, with `replaced`, be the
   * whole document as just saved, which starts the undo history afresh. A
   * save says which is needed, if either: writing a file ends the browser's
   * access to the version of it that was opened.
   */
  rebase(source: DocSource, replaced?: boolean, measure?: boolean): DocInfo;
  /**
   * Draw a page at `scale` pixels per point; with `area`, only that part of
   * the picture (in its pixels), so that a page larger than the screen is
   * not drawn whole, and several engines can share the work of one picture.
   */
  renderPage(index: number, scale: number, area?: Rect): RenderResult;

  rotatePages(indices: number[], degrees: number): DocInfo;
  deletePages(indices: number[]): DocInfo;
  /**
   * Move pages so they sit, in ascending order, at gap `to`: the gap before
   * page `to` in the current numbering (so `to` = page count means the end).
   */
  movePages(indices: number[], to: number): DocInfo;
  /** Put all pages in a new order: `order` names, for each place, the page that goes there. */
  orderPages(order: number[]): DocInfo;
  /** The tilt of a page, measured on an image of it; null when the page shows no clear angle. The document does not change. */
  measureTilt(page: number): Tilt | null;
  /**
   * Remove the tilt of pages: turn what is on each one counterclockwise by its tilt
   * (degrees clockwise as the reader sees the page). One undo step. No image is compressed again.
   */
  straightenPages(tilts: PageTilt[]): DocInfo;
  /** The words of a page's own text whose centers are inside an area of the page. */
  pageAreaText(page: number, area: PageArea): string;
  /** An image of an area of a page only, for the reader of characters. */
  areaImage(page: number, area: PageArea, dpi: number): OcrInput;
  /**
   * Insert every page of another PDF before page `at`, with its comments, links and form
   * fields. With `bookmarks`, its bookmarks come too, under one named `bookmarks.name` when given.
   */
  insertPdf(bytes: Uint8Array, at: number, password?: string, bookmarks?: { name?: string }): DocInfo;
  insertBlankPages(at: number, count: number, size: PageSize): DocInfo;
  /**
   * Put the content of another PDF's pages, from `sourceFrom`, in place of `count` pages from `at`.
   * Bookmarks and links to those pages, and the comments on them, stay.
   */
  replacePages(at: number, count: number, bytes: Uint8Array, sourceFrom: number, password?: string): DocInfo;
  pageBoxes(page: number): PageBoxes;
  /** Trim the visible page by these margins, measured from the edges of the whole sheet; all zeros shows the whole sheet again. */
  cropPages(pages: number[], margins: Margins): DocInfo;
  resizePages(pages: number[], size: PageSize, options: { scaleContent: boolean; anchor: "center" | "top-left" }): DocInfo;
  /** How the pages are numbered for the reader ("iv", "A-3"), as ranges, and as the labels of some pages. */
  labelRanges(): LabelRange[];
  setLabelRanges(ranges: LabelRange[]): DocInfo;
  pageLabels(from: number, count: number): string[];
  /** The header and footer, watermark and background this app has put on the pages. */
  stamped(): Stamped;
  /** Each puts its kind on the pages in place of what was there; null takes it off. */
  setHeaderFooter(spec: HeaderFooter | null): DocInfo;
  setWatermark(spec: Watermark | null): DocInfo;
  setBackground(spec: Background | null): DocInfo;
  /** The files that splitting the document this way would make. */
  splitPlan(by: SplitBy): SplitPart[];
  /** One of those files; the open document is unchanged. */
  extractPart(part: SplitPart): Uint8Array;
  /** Build a new PDF from the given pages; the open document is unchanged. */
  extractPages(indices: number[]): Uint8Array;

  /** The annotations on a page, without the replies to them (see comments). */
  getAnnotations(page: number): AnnotInfo[];
  addAnnotation(page: number, spec: AnnotSpec): DocInfo;
  moveAnnotation(page: number, id: number, dx: number, dy: number): DocInfo;
  updateAnnotation(page: number, id: number, patch: AnnotPatch): DocInfo;
  /** Delete an annotation, with the replies to it and anything it is grouped with. */
  deleteAnnotation(page: number, id: number): DocInfo;
  /** Scale an annotation by the given factors, keeping its top-left corner fixed. */
  resizeAnnotation(page: number, id: number, sx: number, sy: number): DocInfo;
  /** The name to put on annotations and replies made from now on; empty for none. Not an edit. */
  setAuthor(name: string): void;

  /**
   * The annotations on `count` pages from page `from`, each with its replies.
   * Pages with none are left out, as are form fields, links and pop-ups.
   * Quick enough to go through a long document a stretch at a time.
   */
  comments(from: number, count: number): PageComments[];
  /** Answer an annotation, or a reply to one. Replies are not drawn on the page. */
  addReply(page: number, id: number, text: string): DocInfo;
  updateReply(page: number, replyId: number, text: string): DocInfo;
  /** Delete one reply. Answers to it are kept, as answers to what it answered. */
  deleteReply(page: number, replyId: number): DocInfo;

  /** Every comment and form value, in a file other PDF programs can read: XFDF (XML) or FDF. */
  exportComments(format: "xfdf" | "fdf", fileName?: string): Uint8Array;
  /**
   * Add the comments and form values of an XFDF or FDF file, as one undo step. A comment
   * with the name of one already here replaces it. `skipped` says what was left out and why.
   */
  importComments(bytes: Uint8Array): { info: DocInfo; added: number; fieldsSet: number; skipped: string[] };

  getFields(page: number): FieldInfo[];
  /** Set the value of a text field, or the selected option of a combo or list box. */
  setFieldValue(page: number, id: number, value: string): DocInfo;
  /** Check or uncheck a checkbox, or select a radio button. */
  toggleField(page: number, id: number): DocInfo;
  /** Make all annotations and form fields a permanent part of the page content. */
  flatten(): DocInfo;

  /** A page's form fields with everything that can be set about them, in tab order. */
  formFields(page: number): FormField[];
  /** Every field of the document, by page and tab order. */
  allFields(): FieldSummary[];
  /** Make fields on a page, as one step; `ids` are the new widgets'. */
  addFields(page: number, items: NewField[]): { info: DocInfo; ids: number[] };
  /** Change fields of a page, as one step: properties, or where they are. */
  updateFields(page: number, changes: { id: number; patch: Partial<FieldProps> }[]): DocInfo;
  deleteFields(page: number, ids: number[]): DocInfo;
  /** Copies of fields on the same page, moved by `offset`, under new names. */
  duplicateFields(page: number, ids: number[], offset: Point): { info: DocInfo; ids: number[] };
  tabOrder(page: number): { order: TabOrder; ids: number[] };
  setTabOrder(page: number, order: TabOrder, ids?: number[]): DocInfo;
  /** The names of the calculated fields, in the order they are worked out. */
  calculationOrder(): string[];
  setCalculationOrder(names: string[]): DocInfo;
  /** Places on a page that look as though a field belongs there. Changes nothing. */
  detectFields(page: number): FieldProposal[];
  /** What a field with this format would show for a value. */
  formatSample(format: FieldFormat, value: string): string;
  /** The fields that carry data, with their values: what exportFormData would write. */
  formDataSummary(): { name: string; values: string[] }[];
  /** The form's values alone, as a file of the given kind. */
  exportFormData(format: FormDataFormat, fileName?: string): Uint8Array;
  /** Fill the form in from a data file (FDF, XFDF, CSV, tab-separated text or JSON). */
  importFormData(bytes: Uint8Array, fileName?: string): FormImportResult & { info: DocInfo };
  /** Put every field back to its default value. */
  resetForm(): DocInfo;
  /** The text between two points on a page, in reading order. */
  selectText(page: number, from: Point, to: Point): TextSelection;

  /** The lines of page text that replaceTextLine can change. */
  getTextLines(page: number): TextLine[];
  /**
   * Replace a line of page text, given as getTextLines returned it. The new
   * text starts at the same place and nothing around it moves. It is set in
   * the document's own fonts where they have the characters, and otherwise
   * in a standard font of similar style. No parts, or only blank ones,
   * deletes the line.
   */
  replaceTextLine(page: number, line: TextLine, parts: TextPart[]): DocInfo;

  /** The page's text grouped into paragraphs, for replaceParagraph. */
  getParagraphs(page: number): TextParagraph[];
  /**
   * Replace a paragraph, given as getParagraphs returned it. The new text is
   * wrapped to the paragraph's width at its own line spacing. Text around
   * the paragraph does not move: a paragraph that grows needs empty space
   * below it, and one that shrinks leaves a gap.
   */
  replaceParagraph(page: number, paragraph: TextParagraph, parts: TextPart[]): DocInfo;

  /** Draw new text over the page's content, in a standard font. It can then be edited as any paragraph. */
  addText(page: number, box: TextBox, text: string, style: TextStyle): DocInfo;
  /** Move a paragraph so its top-left is at `at`, and/or wrap it again to `width`. */
  setParagraphBox(page: number, paragraph: TextParagraph, box: { at?: Point; width?: number }): DocInfo;
  /**
   * Replace what a search for `query` finds on `pages`, as one step. With
   * `only`, just that hit of the single page given, counted as search counts
   * the page's hits. Throws when nothing could be replaced.
   */
  replaceText(query: string, replacement: string, options: SearchOptions, pages: number[], only?: number): ReplaceResult & { info: DocInfo };

  /** The pictures, drawings and groups a page's content draws, in drawing order. */
  pageObjects(page: number): PageObject[];
  /** Move, scale or turn one object by a matrix in page space. */
  transformObject(page: number, object: PageObject, matrix: Matrix): DocInfo;
  deleteObject(page: number, object: PageObject): DocInfo;
  /** Put another picture (PNG or JPEG) where this one is. */
  replaceImage(page: number, object: PageObject, bytes: Uint8Array): DocInfo;
  /** Show only part of a picture. The hidden part stays in the file. */
  cropImage(page: number, object: PageObject, crop: ImageCrop): DocInfo;
  /** Draw a new picture (PNG or JPEG) over the page's content. */
  addImage(page: number, bytes: Uint8Array, bounds: Rect): DocInfo;
  /** A picture's pixels, as a PNG. */
  objectPicture(page: number, object: PageObject): Uint8Array;
  orderObject(page: number, object: PageObject, to: "front" | "back"): DocInfo;

  /** The document's bookmarks, as a tree. */
  outline(): OutlineNode[];
  /** The links on a page: where each is, and the page or address it leads to. */
  links(page: number): PageLink[];
  /** The links on a page as they can be changed: each with its place in the list. */
  editableLinks(page: number): EditableLink[];
  addLink(page: number, bounds: Rect, target: LinkTarget): DocInfo;
  updateLink(page: number, link: EditableLink, patch: { bounds?: Rect; target?: LinkTarget }): DocInfo;
  deleteLink(page: number, link: EditableLink): DocInfo;
  /** A new bookmark as child number `index` of the one at `parent` ([] is the top level). */
  addBookmark(parent: BookmarkPath, index: number, item: { title: string; target: LinkTarget }): DocInfo;
  updateBookmark(path: BookmarkPath, patch: BookmarkPatch): DocInfo;
  /** Move a bookmark and those under it. `toParent` is a path before the move; `index` its place after it. */
  moveBookmark(path: BookmarkPath, toParent: BookmarkPath, index: number): DocInfo;
  deleteBookmark(path: BookmarkPath): DocInfo;
  properties(): DocumentProperties;
  /**
   * Find text on `count` pages from page `from`. Pages with nothing found
   * are left out. A long document is searched a stretch at a time, by
   * several engines at once (see EngineClient.search).
   */
  searchPages(query: string, options: SearchOptions, from: number, count: number): PageHits[];
  /** Files carried inside the document. */
  attachments(): AttachmentInfo[];
  attachmentBytes(id: string): Uint8Array;
  /** The document's layers, which can be shown and hidden. */
  layers(): LayerInfo[];
  /**
   * Show or hide a layer, for viewing only: the file is not changed and it
   * is not an undo step. Returns every layer as it now is, since showing
   * one of an either-or set hides the others.
   */
  setLayerVisible(id: number, visible: boolean): LayerInfo[];

  /**
   * Offer a font for characters that neither the document's fonts nor the
   * standard ones have. `index` picks a face within a font collection.
   */
  addFallbackFont(name: string, bytes: Uint8Array, index: number): void;

  /** The bytes each edit added to the file, from edit `from` on, including undone ones. */
  sections(from: number): Uint8Array[];
  /**
   * For an engine that only draws: take on another engine's history. Keep
   * the first `keep` edits already held, add the rest, and show the
   * document as it is after `position` of them.
   */
  follow(keep: number, added: Uint8Array[], position: number): void;
  /**
   * For a file served to the engine's worker in blocks: the blocks read so
   * far. Given to another engine opening the same file, they save it
   * finding its way block by block. Empty for any other source.
   */
  blocksRead(): number[];

  undo(): DocInfo;
  redo(): DocInfo;
  /** Serialize the document. The undo history is kept. */
  save(options?: SaveOptions): SaveResult;

  /** How the document is protected, and what its reader may do. `pending`: other protection has been set and takes effect at the next save. */
  security(): SecurityInfo & { pending?: boolean };
  /** Give the permissions password of a document that opened without it, to get full rights. */
  unlock(password: string): DocInfo;
  /** What is wrong with some protection settings, in words; none when they are fine. */
  checkSecurity(settings: SecuritySettings): string[];
  /** Protection to give the document when it is next saved (null: none at all). Needs full rights to the document. */
  setSecurity(settings: SecuritySettings | null): DocInfo;

  /** Areas marked for redaction, on the pages given or on all. */
  redactMarks(pages?: number[]): RedactMark[];
  addRedactMarks(marks: NewRedactMark[]): { info: DocInfo; ids: number[] };
  updateRedactMark(page: number, id: number, patch: { quads?: Quad[]; look?: Partial<RedactLook> }): DocInfo;
  removeRedactMarks(page: number, ids: number[]): DocInfo;
  /** Mark whole pages. */
  redactPages(pages: number[], look?: Partial<RedactLook>): DocInfo;
  /** Look for things to mark. Changes nothing. */
  findToRedact(pages: number[], patterns: RedactPattern[]): RedactHit[];
  /**
   * Remove for good what is under the marks (on the pages given, or all).
   * `leftBehind` is any text still found in the redacted areas afterwards:
   * empty unless something went wrong. The next save rewrites the whole
   * file, so that no earlier version of it is kept inside.
   */
  applyRedactions(pages?: number[]): RedactResult & { leftBehind: { page: number; text: string }[]; info: DocInfo };

  /** What the document holds that does not show. Changes nothing. */
  inspectHidden(): HiddenItem[];
  removeHidden(kinds: HiddenKind[]): { removed: Partial<Record<HiddenKind, number>>; info: DocInfo };

  /** The signatures the document has, oldest first, each with whether what came after it is allowed. */
  signatures(): (SignatureInfo & { allowed: { ok: boolean; why: string } })[];
  /**
   * Put a signature in the document with room left for the signature
   * itself, which native code then computes and writes into the file. The
   * document must have no unsaved changes. Once the file is written and
   * signed, give it to the engine again with rebase(file, true); if signing
   * fails, undo and save.
   */
  /**
   * Take back a signature that was prepared and then could not be made: the
   * field made for it is gone again. Gives the file as it was before, to be
   * written back like a save.
   */
  abandonSignature(): SaveResult;
  prepareSignature(request: SignRequest): PreparedSignature & { info: DocInfo };
}

export type EngineMethod = keyof EngineApi;

export interface EngineRequest {
  id: number;
  method: EngineMethod;
  args: unknown[];
}

export type EngineResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

/** Error message the engine throws when a document needs a (correct) password. */
export const PASSWORD_REQUIRED = "PASSWORD_REQUIRED";

/**
 * Prefix of the error replaceTextLine throws when no available font has some
 * of the new text's characters; the characters follow the prefix.
 */
export const MISSING_GLYPHS = "MISSING_GLYPHS:";
