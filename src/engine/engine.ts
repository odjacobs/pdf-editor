/// MuPDF-backed implementation of EngineApi. It takes the mupdf module as an
/// argument, so the same code runs in the app's Web Worker and under Node
/// for tests and benchmarks.
import { attachmentBytes, attachments, layers, setLayerVisible } from "./extras";
import { dateEntry, deletedWith, putText, readEntries, replyRoots, textEntry, writtenAt, type Entry } from "./comments";
import {
  changeCallout,
  makeCallout,
  makeCaret,
  makeFileAttachment,
  makeMeasure,
  makePolygon,
  makeReplace,
  redraw,
  remeasure,
} from "./markup";
import { links, outline, properties } from "./navigation";
import * as organize from "./organize";
import { measureTilt, MOST_TILT_PIXELS, TILT_PPI } from "./deskew";
import * as stamping from "./stamping";
import * as navEdit from "./nav-edit";
import * as objects from "./objects";
import * as formData from "./form-data";
import * as security from "./security";
import * as convert from "./convert";
import * as layout from "./layout";
import * as ocr from "./ocr";
import * as optimizing from "./optimize";
import * as standards from "./standards";
import { excelWorkbook } from "./office-excel";
import { powerPointPresentation } from "./office-powerpoint";
import { wordDocument } from "./office-word";
import * as sanitize from "./sanitize";
import * as redact from "./redact";
import * as signPrepare from "./sign-prepare";
import type { SecuritySettings } from "./protect-types";
import * as formEdit from "./form-edit";
import * as formRun from "./form-run";
import * as detect from "./detect-fields";
import { formatValue, readScripts, writeScripts } from "./form-script";
import type { FormImportResult } from "./form-types";
import { exportFdf, exportXfdf, importFdf, importXfdf, type ImportResult } from "./xfdf";
import { searchPages } from "./search";
import { compareApi } from "./compare";
import { tagsApi } from "./tags";
import { preflightApi } from "./preflight";
import { actionsApi } from "./actions";
import { afterToggle, documentOpened, duringEdit, scriptsApi } from "./scripts";
import { portfolioApi } from "./portfolio";
import { changeScreenRect, mediaApi } from "./media";
import { model3dApi } from "./model3d";
import { UNCHANGED, type EngineContext } from "./context";
import type * as MuPDF from "mupdf";
import {
  PASSWORD_REQUIRED,
  type AnnotInfo,
  type AnnotSpec,
  type CommentInfo,
  type DocInfo,
  type DocSource,
  type EngineApi,
  type FieldInfo,
  type FieldKind,
  type Point,
  type PageComments,
  type PageInfo,
  type RenderResult,
  type Rgb,
  type SaveResult,
} from "./types";
import { bytesAccess, compose, readSection, writeSection, type RandomAccess, type Section } from "./revisions";
import { createTextEditor } from "./text-edit";
import type { ReplaceResult } from "./edit-types";


/** One edit in the document's history: the section of changed objects it added to the file. */
interface Step {
  /** Unlike its place in the history, never reused: tells two histories apart after an undo and a new edit. */
  id: number;
  name: string;
  /** The section taken apart, for writing saves; null in an engine that only follows another's history. */
  section: Section | null;
  bytes: Uint8Array;
  /** Where this section's object index starts in the file. */
  xref: number;
  /** The original file keeps what this edit removed, so only a full rewrite gets rid of it. */
  leavesTraces: boolean;
}

// garbage=4 also merges identical objects, such as a replacement font that
// ended up in the document more than once. Object streams pack the file's
// structure compactly; without them a saved file can outgrow its original.
const SAVE_OPTIONS = "garbage=4,compress=yes,objstms=yes";


/** A fresh engine with no document open. */
export function createEngine(mupdf: typeof MuPDF): EngineApi {
  stamping.useMupdf(mupdf);
  objects.useMupdf(mupdf);
  sanitize.useMupdf(mupdf);
  convert.useMupdf(mupdf);
  layout.useMupdf(mupdf);
  ocr.useMupdf(mupdf);
  optimizing.useMupdf(mupdf);
  standards.useMupdf(mupdf);
  signPrepare.useMupdf(mupdf);
  formEdit.useMupdf(mupdf);
  formEdit.useScripts({ read: readScripts, write: writeScripts, show: formatValue });
  detect.useMupdf(mupdf);
  let textEditor: ReturnType<typeof createTextEditor> | null = null;
  const texts = () => (textEditor ??= createTextEditor(mupdf));
  let doc: MuPDF.PDFDocument | null = null;
  /** Needed again each time the document is reloaded at another point in its history. */
  let docPassword: string | undefined;
  /** What the last document opened said about passwords: whether one was needed, and what the one given unlocked. */
  let lastOpened: { needed: boolean; result: number | undefined } = { needed: false, result: undefined };
  /** The same, for the document being worked on. */
  let access = lastOpened;
  /** Protection to give the document at the next save: null for none, undefined for no change. */
  let pendingSecurity: SecuritySettings | null | undefined;
  /** Set between a save that changed the protection and the engine being given the written file: the password that opens it. */
  let passwordOnceWritten: { password: string | undefined } | null = null;
  /**
   * The file as it was opened; its first `baseSize` bytes are never changed.
   * Small files are held in memory and large ones are read from disk as needed.
   */
  let base: RandomAccess = bytesAccess(new Uint8Array());
  let baseSize = 0;
  let baseInMemory = true;
  /** Every edit made, including undone ones that can be redone. */
  let steps: Step[] = [];
  /** How many of `steps` are in effect. */
  let position = 0;
  let nextStepId = 1;
  /** Drawing instructions of recently drawn pages, ready to be drawn again at another size. */
  const lists = new Map<number, MuPDF.DisplayList>();
  const LISTS_KEPT = 4;
  /** The position at which the document matched the file; -1 once that point is gone. */
  let savedAt = 0;
  /** True while MuPDF must be kept from copying the original file into a save (see changesOf). */
  let withholdFile = false;
  /** Set once a large font has been embedded, so every save subsets fonts. */
  let subsetOnSave = false;
  /** Page sizes, recomputed only after something that can change them. */
  let pageCache: PageInfo[] | null = null;
  /** Layers the user has shown or hidden, by id: for viewing only, never written to the file. */
  const layerChoices = new Map<number, boolean>();
  /** Who to name as the author of new annotations. */
  let author = "";
  /** Counts the annotations added, for their names. */
  let annotNames = 0;
  /** Extracted text of the page most recently used for text selection. */
  let textCache: { index: number; text: MuPDF.StructuredText } | null = null;

  function dropLists() {
    for (const list of lists.values()) list.destroy();
    lists.clear();
  }

  function displayList(index: number): MuPDF.DisplayList {
    let list = lists.get(index);
    if (list) lists.delete(index);
    else {
      const page = requireDoc().loadPage(index);
      try {
        list = page.toDisplayList(true);
      } finally {
        page.destroy();
      }
    }
    lists.set(index, list);
    if (lists.size > LISTS_KEPT) {
      const oldest = lists.keys().next().value!;
      lists.get(oldest)!.destroy();
      lists.delete(oldest);
    }
    return list;
  }

  /**
   * A page's size, read from the page's own entries. Loading the page would
   * give the same answer but also reads its annotations and form fields,
   * which is far too slow to do for every page of a long document.
   */
  function pageSize(d: MuPDF.PDFDocument, index: number): PageInfo {
    const obj = d.findPage(index);
    const box = (name: string): number[] | null => {
      const value = obj.getInheritable(name);
      if (!value.isArray() || value.length < 4) return null;
      const n = [0, 1, 2, 3].map((k) => value.get(k).asNumber());
      const rect = [Math.min(n[0], n[2]), Math.min(n[1], n[3]), Math.max(n[0], n[2]), Math.max(n[1], n[3])];
      return rect[2] - rect[0] >= 1 && rect[3] - rect[1] >= 1 ? rect : null;
    };
    let rect = box("MediaBox") ?? [0, 0, 612, 792];
    const crop = box("CropBox");
    if (crop) {
      const cut = [Math.max(rect[0], crop[0]), Math.max(rect[1], crop[1]), Math.min(rect[2], crop[2]), Math.min(rect[3], crop[3])];
      if (cut[2] - cut[0] >= 1 && cut[3] - cut[1] >= 1) rect = cut;
    }
    const unit = obj.get("UserUnit");
    const scale = unit.isNumber() && unit.asNumber() > 0 ? unit.asNumber() : 1;
    const turn = obj.getInheritable("Rotate");
    const sideways = turn.isNumber() && Math.abs(Math.round(turn.asNumber() / 90)) % 2 === 1;
    const [width, height] = [(rect[2] - rect[0]) * scale, (rect[3] - rect[1]) * scale];
    return sideways ? { width: height, height: width } : { width, height };
  }

  function dropCaches(pagesToo: boolean) {
    dropLists();
    textCache?.text.destroy();
    textCache = null;
    if (pagesToo) {
      pageCache = null;
      textEditor?.reset();
    }
  }

  function requireDoc(): MuPDF.PDFDocument {
    if (!doc) throw new Error("No document is open");
    return doc;
  }

  function openPdf(from: Uint8Array | MuPDF.Stream, password?: string): MuPDF.PDFDocument {
    const opened = mupdf.Document.openDocument(from, "application/pdf");
    const pdf = opened.asPDF();
    if (!pdf) {
      opened.destroy();
      throw new Error("The program can open only PDF files");
    }
    // Asked once, and before any password is tried: asking again afterwards spoils MuPDF's key.
    const needed = pdf.needsPassword();
    let result: number | undefined;
    if (needed || password) {
      result = pdf.authenticatePassword(password ?? "");
      if (!result) {
        pdf.destroy();
        throw new Error(PASSWORD_REQUIRED);
      }
    }
    lastOpened = { needed, result };
    return pdf;
  }

  /** The document as it was after the first `count` edits, loaded afresh. */
  function openAt(count: number): MuPDF.PDFDocument {
    const file = compose(base, baseSize, steps.slice(0, count).map((s) => s.bytes));
    const stream = new mupdf.Stream({
      fileSize: () => file.size,
      // See changesOf for why the start of the file is sometimes withheld.
      read: (memory, offset, length, at) => (withholdFile && at === 0 ? 0 : file.read(memory, offset, length, at)),
      close() {},
    });
    const opened = openPdf(stream, docPassword);
    access = lastOpened;
    return opened;
  }

  /** How the open document is protected, and with what rights it was opened. */
  const securityNow = () => security.securityInfo(requireDoc(), access.result, access.needed);

  /** What kind of change an edit is, by its name: for a protected document, which allows some kinds and not others. */
  function kindOf(name: string): security.EditKind {
    if (/^(Fill in field|Check field|Import form data|Reset form)$/.test(name)) return "form-fill";
    // Comments are added under the name of their kind ("Add Highlight").
    if (/annotation|reply|comments/i.test(name) || /^Add [A-Z]/.test(name)) return "comments";
    if (/form field|tab order|calculation order|^Flatten$/.test(name)) return "form-design";
    if (/^(Rotate|Delete|Move|Insert|Insert blank|Replace|Crop|Resize|Number|Straighten) pages$|^Sort pages$/.test(name)) return "pages";
    if (name === "Sign") return "sign";
    return "content";
  }

  const WORDS: Record<security.EditKind, string> = {
    content: "change its content",
    comments: "add or change comments",
    "form-fill": "fill its form",
    "form-design": "change its form",
    pages: "change its pages",
    sign: "sign it",
    copy: "copy its content",
    print: "print it",
  };

  /** Refuse a change that the document's protection does not allow its reader. */
  function checkAllowed(kind: security.EditKind) {
    if (!access.needed && access.result === undefined && !requireDoc().getTrailer().get("Encrypt").isDictionary()) return;
    if (!security.may(securityNow(), security.needs(kind))) {
      throw new Error(`The document has protection. You cannot ${WORDS[kind]}. To remove this limit, type the permissions password (Protect > Protect with a password).`);
    }
  }

  /** Whether the document carries a signature: such a file is only ever added to, since rewriting it would break the signature. */
  function isSigned(d: MuPDF.PDFDocument): boolean {
    const fields = d.getTrailer().get("Root", "AcroForm", "Fields");
    const walk = (list: MuPDF.PDFObject, depth: number): boolean => {
      if (!list.isArray() || depth > 32) return false;
      for (let i = 0; i < list.length; i++) {
        const node = list.get(i);
        if (!node.isDictionary()) continue;
        const type = node.getInheritable("FT");
        if (type.isName() && type.asName() === "Sig" && node.get("V").isDictionary()) return true;
        if (walk(node.get("Kids"), depth + 1)) return true;
      }
      return false;
    };
    return walk(fields, 0);
  }

  /** Go on from a file just written in memory, as though it had been opened: its history starts again. */
  function restart(bytes: Uint8Array, password: string | undefined) {
    [base, baseSize, baseInMemory] = [bytesAccess(bytes), bytes.length, true];
    [steps, position, savedAt, docPassword] = [[], 0, 0, password];
    [pendingSecurity, passwordOnceWritten] = [undefined, null];
    layerChoices.clear();
    reload();
  }

  /** Make the open document the one at `position` in the history. */
  function reload() {
    dropCaches(true);
    doc?.destroy();
    doc = null;
    doc = openAt(position);
    showLayersAsChosen();
  }

  /** Layers are shown or hidden in the loaded document only, so each fresh load is told the choices again. */
  function showLayersAsChosen() {
    for (const [id, visible] of layerChoices) {
      try {
        setLayerVisible(requireDoc(), id, visible);
      } catch {
        // The layer is gone, as after an undo: nothing to show or hide.
      }
    }
  }

  /**
   * The changes made to `d` since it was loaded, as MuPDF writes them for an
   * incremental save. MuPDF starts such a save by copying the original file
   * from its first byte; it is told the file ends there, which leaves only
   * the changes, however large the file. Reads anywhere else still work,
   * because a changed object's stream may have to be fetched from the file.
   * Afterwards `d` must not be used again: its idea of where objects are in
   * the file is wrong.
   */
  function changesOf(d: MuPDF.PDFDocument): Uint8Array {
    withholdFile = true;
    try {
      return toBytes(d.saveToBuffer("incremental"));
    } finally {
      withholdFile = false;
    }
  }

  /** Record what the open document has had done to it as the next step of the history. */
  function commit(name: string, leavesTraces: boolean) {
    const changes = changesOf(requireDoc());
    if (changes.length) {
      const section = readSection(changes);
      const start = steps.slice(0, position).reduce((n, s) => n + s.bytes.length, baseSize);
      // The document was loaded from the file as it stands, so the section
      // already names the right previous index.
      const { bytes, xref } = writeSection([section], start, section.prev);
      // An edit made after undoing discards the steps that were undone,
      // and with them the saved state if it was among them.
      if (savedAt > position) savedAt = -1;
      steps.length = position;
      steps.push({ id: nextStepId++, name, section, bytes, xref, leavesTraces });
      position++;
    }
    reload();
  }

  /** `measure` false leaves out the page sizes unless they are already known: finding them reads every page's entry in the file. */
  function docInfo(measure = true): DocInfo {
    const d = requireDoc();
    if (!pageCache && !measure) return { pages: [], canUndo: position > 0, canRedo: position < steps.length, dirty: position !== savedAt, history: { ids: steps.map((s) => s.id), position } };
    if (!pageCache) {
      pageCache = [];
      const count = d.countPages();
      for (let i = 0; i < count; i++) pageCache.push(pageSize(d, i));
    }
    return {
      pages: pageCache,
      title: d.getMetaData("info:Title") || undefined,
      canUndo: position > 0,
      canRedo: position < steps.length,
      dirty: position !== savedAt || pendingSecurity !== undefined,
      history: { ids: steps.map((s) => s.id), position },
    };
  }

  /**
   * Run an edit as a single undo step. `changesPages` is false for edits that
   * cannot add, remove, reorder or resize pages. `leavesTraces` marks edits
   * whose point is to remove something, which the next save must really remove.
   */
  function edit(name: string, run: (d: MuPDF.PDFDocument) => void, changesPages = true, leavesTraces = false): DocInfo {
    const d = requireDoc();
    checkAllowed(kindOf(name));
    const pages = changesPages ? null : pageCache;
    dropCaches(changesPages);
    try {
      // Field scripts answer for the length of the edit, so that what they change is part of it.
      duringEdit(context, d, () => run(d));
      commit(name, leavesTraces);
    } catch (err) {
      // Back to the document as it was before the edit began; one that changed nothing has it still.
      if (err === UNCHANGED) pageCache = pages;
      else reload();
      throw err;
    }
    pageCache = pages;
    return docInfo();
  }

  /**
   * Load a page and its annotations for the duration of `run`. Pages are never
   * kept between calls: a page object held across an undo or redo goes stale.
   */
  function withPage<T>(index: number, run: (page: MuPDF.PDFPage, annots: MuPDF.PDFAnnotation[]) => T): T {
    const page = requireDoc().loadPage(index);
    const annots = page.getAnnotations();
    try {
      return run(page, annots);
    } finally {
      for (const annot of annots) annot.destroy();
      page.destroy();
    }
  }

  const annotId = (annot: MuPDF.PDFAnnotation) => annot.getObject().asIndirect();

  function findAnnot(annots: MuPDF.PDFAnnotation[], id: number): MuPDF.PDFAnnotation {
    const annot = annots.find((a) => annotId(a) === id);
    if (!annot) throw new Error("That comment no longer exists");
    return annot;
  }

  function toRgb(color: number[]): Rgb | null {
    if (color.length === 3) return [color[0], color[1], color[2]];
    if (color.length === 1) return [color[0], color[0], color[0]];
    if (color.length === 4) {
      const [c, m, y, k] = color;
      return [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)];
    }
    return null;
  }

  const MARKUP_TYPES = ["Highlight", "Underline", "StrikeOut", "Squiggly"];
  const TEXT_TYPES = ["FreeText", "Text", "Caret"];
  /** Kinds drawn at a size of their own. */
  const FIXED_SIZE_TYPES = ["Text", "Caret", "FileAttachment"];

  /** PDF numbers come back in single precision: 0.4 as 0.4000000059. */
  const tidy = (n: number) => Math.round(n * 1000) / 1000;

  /** Reads from `entries`, the page's list, what `annot` replies to or is grouped with. */
  function annotInfo(annot: MuPDF.PDFAnnotation, entries: Entry[]): AnnotInfo {
    const type = annot.getType();
    const color = type === "FreeText" ? annot.getDefaultAppearance().color : annot.getColor();
    const id = annotId(annot);
    const object = annot.getObject();
    const entry = entries.find((e) => e.id === id);
    // Text markup stays on its text, and so does anything grouped with some: the caret of a text replacement.
    const tied =
      MARKUP_TYPES.includes(type) ||
      (entry?.grouped && MARKUP_TYPES.includes(entries.find((e) => e.id === entry.parent)?.subtype ?? "")) ||
      entries.some((e) => e.grouped && e.parent === entry?.id && MARKUP_TYPES.includes(e.subtype));
    return {
      id,
      type,
      bounds: annot.getBounds(),
      contents: annot.getContents(),
      color: toRgb(color),
      movable: !tied,
      hasText: TEXT_TYPES.includes(type),
      resizable: !tied && !FIXED_SIZE_TYPES.includes(type),
      keepAspect: type === "Ink" || type === "Stamp",
      author: textEntry(object, "T"),
      subject: textEntry(object, "Subj"),
      opacity: tidy(annot.getOpacity()),
      borderWidth: annot.hasBorder() ? tidy(annot.getBorderWidth()) : null,
      created: dateEntry(object, "CreationDate"),
      modified: dateEntry(object, "M"),
      replyTo: entry?.parent ?? null,
      intent: object.get("IT").isName() ? object.get("IT").asName() : null,
      // What the PDF calls a text box's colour is its background; its text has a colour of its own.
      fill: toRgb(type === "FreeText" ? annot.getColor() : annot.hasInteriorColor() ? annot.getInteriorColor() : []),
    };
  }

  /** A new annotation with what they all have: a name, an author, and dates. */
  function createAnnot(page: MuPDF.PDFPage, type: MuPDF.PDFAnnotationType): MuPDF.PDFAnnotation {
    const annot = page.createAnnotation(type);
    const object = annot.getObject();
    // A name of its own (the PDF's /NM). Without one, two annotations alike in every
    // respect are merged into one object by a whole save, and the page then lists it twice.
    object.put("NM", requireDoc().newString(`pe-${Date.now().toString(36)}-${(annotNames++).toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`));
    putText(requireDoc(), object, "T", author);
    const now = new Date();
    annot.setCreationDate(now);
    annot.setModificationDate(now);
    return annot;
  }

  /** After a change to an annotation: draw it again and note when it was changed. */
  function changed(page: MuPDF.PDFPage, annot: MuPDF.PDFAnnotation) {
    annot.setModificationDate(new Date());
    redraw(mupdf, page, annot);
  }

  /** Change a reply, or fail if it is not there. */
  function editReply(name: string, index: number, id: number, run: (reply: MuPDF.PDFAnnotation, entry: Entry, entries: Entry[], page: MuPDF.PDFPage) => void) {
    return edit(
      name,
      () =>
        withPage(index, (page, annots) => {
          const entries = readEntries(page.getObject());
          if (!replyRoots(entries).has(id)) throw new Error("That reply no longer exists");
          run(findAnnot(annots, id), entries.find((e) => e.id === id)!, entries, page);
        }),
      false,
    );
  }

  function fieldKind(widget: MuPDF.PDFWidget): FieldKind {
    if (widget.isText()) return "text";
    if (widget.isCheckbox()) return "checkbox";
    if (widget.isRadioButton()) return "radio";
    if (widget.isComboBox()) return "combo";
    if (widget.isListBox()) return "list";
    return "other";
  }

  function fieldInfo(widget: MuPDF.PDFWidget): FieldInfo {
    const kind = fieldKind(widget);
    const state = widget.getObject().get("AS");
    return {
      id: annotId(widget),
      name: widget.getName(),
      kind,
      bounds: widget.getBounds(),
      value: widget.getValue(),
      on: state.isName() && state.asName() !== "Off",
      readOnly: widget.isReadOnly(),
      multiline: kind === "text" && widget.isMultiline(),
      password: kind === "text" && widget.isPassword(),
      maxLength: kind === "text" ? widget.getMaxLen() : 0,
      options: kind === "combo" || kind === "list" ? widget.getOptions() : [],
      // Bit 19 of a combo box's flags: Edit.
      ...(kind === "combo" && widget.getObject().getInheritable("Ff").isNumber() && widget.getObject().getInheritable("Ff").asNumber() & (1 << 18) && { editable: true }),
    };
  }

  /** Like withPage, but for the page's form field widgets. */
  function withWidgets<T>(index: number, run: (widgets: MuPDF.PDFWidget[]) => T): T {
    const page = requireDoc().loadPage(index);
    const widgets = page.getWidgets();
    try {
      return run(widgets);
    } finally {
      for (const widget of widgets) widget.destroy();
      page.destroy();
    }
  }

  /** What follows a change to field values made in bulk: calculations, then how each field shows its value. Filled in with the script module. */
  /** After field values changed in bulk: the calculated fields are worked out, and every field showing a value is drawn again. */
  const afterFormChange = (d: MuPDF.PDFDocument, all = true) => {
    const { recalculated } = formRun.afterChange(d, []);
    formEdit.redrawValues(d, all ? null : recalculated);
  };

  /** A change to how a form is made, as one step. Calculated fields are worked out again, since a change of script or name can change them. */
  function editForm(name: string, run: (d: MuPDF.PDFDocument) => void, recalculate = false) {
    return edit(
      name,
      (d) => {
        run(d);
        if (recalculate) afterFormChange(d, false);
      },
      false,
    );
  }

  function editField(name: string, index: number, id: number, run: (widget: MuPDF.PDFWidget) => void, after?: () => void) {
    return edit(
      name,
      (d) => {
        const field = withWidgets(index, (widgets) => {
          const widget = widgets.find((w) => annotId(w) === id);
          if (!widget) throw new Error("That form field no longer exists");
          if (widget.isReadOnly()) throw new Error("That form field is read-only");
          run(widget);
          // Changing one widget can change others (radio groups, shared names).
          for (const w of widgets) w.update();
          return widget.getName();
        });
        after?.();
        // The fields worked out from this one; then each drawn in its own style, showing its value as its format has it.
        const { recalculated } = formRun.afterChange(d, [field]);
        formEdit.redrawValues(d, [field, ...recalculated]);
      },
      false,
    );
  }

  /** Scale points about the top-left corner of their bounding box. */
  function scalePoints(points: Point[], all: Point[], sx: number, sy: number): Point[] {
    const x0 = Math.min(...all.map((p) => p[0]));
    const y0 = Math.min(...all.map((p) => p[1]));
    return points.map(([x, y]) => [x0 + (x - x0) * sx, y0 + (y - y0) * sy]);
  }

  /** The kind of PDF annotation that a spec is made as: for a Replace, the first of two. */
  function pdfType(spec: AnnotSpec): MuPDF.PDFAnnotationType {
    switch (spec.type) {
      case "Callout":
        return "FreeText";
      case "Replace":
        return "StrikeOut";
      case "NamedStamp":
        return "Stamp";
      case "Measure":
        return spec.kind === "distance" ? "Line" : spec.kind === "area" ? "Polygon" : "PolyLine";
      default:
        return spec.type;
    }
  }

  function checkIndices(indices: number[], count: number): number[] {
    const unique = [...new Set(indices)].sort((a, b) => a - b);
    if (!unique.length) throw new Error("The request has no pages");
    if (unique.some((i) => !Number.isInteger(i) || i < 0 || i >= count)) {
      throw new Error("The page number is out of range");
    }
    return unique;
  }

  function toBytes(buffer: MuPDF.Buffer): Uint8Array {
    const bytes = buffer.asUint8Array().slice();
    buffer.destroy();
    return bytes;
  }

  /** Small files are read into memory in the worker before they get here; anything else is read as needed. */
  function toAccess(source: DocSource): { access: RandomAccess; inMemory: boolean } {
    if (source instanceof Uint8Array) return { access: bytesAccess(source), inMemory: true };
    if ("read" in source) return { access: source, inMemory: false };
    throw new Error("The engine worker must open this kind of file source");
  }

  /** What the features kept in files of their own are lent (see context.ts). */
  const context: EngineContext = {
    mupdf,
    doc: requireDoc,
    edit,
    copy: () => {
      requireDoc();
      return openAt(position);
    },
    openOther(bytes, password) {
      const opened = mupdf.Document.openDocument(bytes, "application/pdf");
      const pdf = opened.asPDF();
      if (!pdf) {
        opened.destroy();
        throw new Error("The program can open only PDF files");
      }
      if ((pdf.needsPassword() || password) && !pdf.authenticatePassword(password ?? "")) {
        pdf.destroy();
        throw new Error(PASSWORD_REQUIRED);
      }
      return pdf;
    },
    checkAllowed,
    checkIndices,
    pageSize,
    toBytes,
    security: () => securityNow(),
    securityPending: () => pendingSecurity !== undefined,
    info: () => docInfo(),
  };

  const api: EngineApi = {
    ...compareApi(context),
    ...tagsApi(context),
    ...preflightApi(context),
    ...actionsApi(context),
    ...scriptsApi(context),
    ...portfolioApi(context),
    ...mediaApi(context),
    ...model3dApi(context),
    open(source, password, measure) {
      const next = toAccess(source);
      const previous = { base, baseSize, baseInMemory, steps, position, docPassword };
      let opened: MuPDF.PDFDocument;
      try {
        [base, baseSize, baseInMemory] = [next.access, next.access.size, next.inMemory];
        [steps, position, docPassword] = [[], 0, password];
        opened = openAt(0);
        if (!opened.canBeSavedIncrementally()) {
          // A damaged file that MuPDF had to repair cannot be added to. Work
          // from a clean copy of it in memory, and save that whole.
          const clean = toBytes(opened.saveToBuffer(""));
          opened.destroy();
          [base, baseSize, baseInMemory] = [bytesAccess(clean), clean.length, true];
          opened = openAt(0);
        }
      } catch (err) {
        ({ base, baseSize, baseInMemory, steps, position, docPassword } = previous);
        throw err;
      }
      dropCaches(true);
      doc?.destroy();
      doc = opened;
      layerChoices.clear();
      savedAt = 0;
      subsetOnSave = false;
      [pendingSecurity, passwordOnceWritten] = [undefined, null];
      documentOpened(context);
      return docInfo(measure);
    },

    inspectHidden: () => sanitize.inspect(requireDoc()),

    removeHidden(kinds) {
      let removed: ReturnType<typeof sanitize.remove> = {};
      // It only unlinks things: they are gone from the file once it is written afresh, at the next save.
      const info = edit(
        "Remove hidden information",
        (d) => {
          removed = sanitize.remove(d, kinds);
          if (!Object.values(removed).some((n) => n)) throw new Error("The program found no data of that kind to remove");
        },
        true,
        sanitize.REMOVAL_LEAVES_TRACES,
      );
      return { removed, info };
    },

    redactMarks: (pages) => redact.marks(requireDoc(), pages),
    findToRedact: (pages, patterns) => redact.find(requireDoc(), pages, patterns),

    addRedactMarks(marks) {
      let ids: number[] = [];
      const info = edit(
        "Mark for redaction",
        (d) => {
          ids = redact.addMarks(d, marks);
        },
        false,
      );
      return { info, ids };
    },

    updateRedactMark: (page, id, patch) => edit("Change redaction mark", (d) => redact.updateMark(d, page, id, patch), false),
    removeRedactMarks: (page, ids) => edit("Remove redaction mark", (d) => redact.removeMarks(d, page, ids), false),
    redactPages: (pages, look) => edit("Mark for redaction", (d) => void redact.markPages(d, pages, look), false),

    applyRedactions(pages) {
      let applied: redact.AppliedRedaction | undefined;
      let leftBehind: { page: number; text: string }[] = [];
      // It leaves traces: the file is written afresh at the next save, so that
      // what was redacted is in no earlier version kept inside it.
      const info = edit(
        "Redact",
        (d) => {
          // Any drawing a mark touches goes whole: MuPDF cannot cut one, and a
          // drawing left in the file under the fill could be uncovered again.
          applied = redact.apply(d, pages, { lineArt: "touched" });
          if (!applied.applied) throw new Error("There are no redaction marks");
          leftBehind = redact.verify(d, applied);
        },
        false,
        true,
      );
      const { applied: count, pages: changed, alsoRemoved } = applied!;
      return { applied: count, pages: changed, alsoRemoved, leftBehind, info };
    },

    signatures() {
      const d = requireDoc();
      const file = compose(base, baseSize, steps.slice(0, position).map((s) => s.bytes));
      const read = (from: number, to: number) => {
        const bytes = new Uint8Array(Math.max(0, to - from));
        const got = file.read(bytes, 0, bytes.length, from);
        return got === bytes.length ? bytes : bytes.subarray(0, got);
      };
      return signPrepare.signatures(d, { size: file.size, read }).map((info) => ({ ...info, allowed: signPrepare.allowed(info) }));
    },

    prepareSignature(request) {
      requireDoc();
      if (position !== savedAt || pendingSecurity !== undefined) throw new Error("Save the document first. Then sign it.");
      // A signature covers the file byte for byte, so the engine has to hold
      // exactly what is on disk. A small document is held as it was opened,
      // with its changes beside it, while its file was written afresh: take
      // up the file as it would be written now. The history ends here, as
      // it would in any case: a signature cannot be undone.
      if (baseInMemory && position > 0) restart(api.save().bytes!, docPassword);
      let made = { fieldName: "", marker: "" };
      edit(
        "Sign",
        (d) => {
          made = signPrepare.addSignature(d, request);
        },
        false,
      );
      try {
        const sections = steps.slice(0, position).map((s) => s.section!);
        const tail = writeSection(sections, baseSize, sections[0].prev).bytes;
        const { byteRange, contents, patched } = signPrepare.locate(tail, made.marker, baseSize);
        savedAt = position;
        if (!baseInMemory) return { tail: patched, offset: baseSize, byteRange, contents, fieldName: made.fieldName, info: docInfo() };
        const whole = new Uint8Array(baseSize + patched.length);
        base.read(whole, 0, baseSize, 0);
        whole.set(patched, baseSize);
        return { tail: whole, offset: 0, byteRange, contents, fieldName: made.fieldName, info: docInfo() };
      } catch (err) {
        // No room was found for the signature: the document goes back to how it was.
        api.undo();
        steps.length = position;
        savedAt = position;
        throw err;
      }
    },

    abandonSignature() {
      requireDoc();
      if (!position || steps[position - 1].name !== "Sign") throw new Error("There is no incomplete signature to remove");
      api.undo();
      steps.length = position;
      const sections = steps.slice(0, position).map((s) => s.section!);
      const tail = sections.length ? writeSection(sections, baseSize, sections[0].prev).bytes : new Uint8Array();
      savedAt = position;
      if (!baseInMemory) return { append: { offset: baseSize, tail }, reread: "same", info: docInfo() };
      const bytes = new Uint8Array(baseSize + tail.length);
      base.read(bytes, 0, baseSize, 0);
      bytes.set(tail, baseSize);
      return { bytes, reread: "none", info: docInfo() };
    },

    security: () => (pendingSecurity === undefined ? securityNow() : { ...securityNow(), pending: true }),
    checkSecurity: (settings) => security.checkSettings(settings),

    unlock(password) {
      requireDoc();
      const before = docPassword;
      docPassword = password;
      try {
        reload();
      } catch (err) {
        docPassword = before;
        reload();
        // A password that opens nothing at all is turned away like one that only opens the document.
        if (err instanceof Error && err.message.includes(PASSWORD_REQUIRED)) throw new Error("That is not the document's permissions password");
        throw err;
      }
      if (!securityNow().fullAccess) {
        docPassword = before;
        reload();
        throw new Error("That is not the document's permissions password");
      }
      return docInfo();
    },

    setSecurity(settings) {
      requireDoc();
      if (!securityNow().fullAccess) throw new Error("You can change the protection of the document only with its permissions password");
      if (settings) {
        const problems = security.checkSettings(settings);
        if (problems.length) throw new Error(problems[0]);
      } else if (!securityNow().encrypted && pendingSecurity === undefined) {
        throw new Error("The document is not protected");
      }
      pendingSecurity = settings;
      return docInfo();
    },

    close() {
      dropCaches(true);
      doc?.destroy();
      doc = null;
      docPassword = undefined;
      base = bytesAccess(new Uint8Array());
      [baseSize, baseInMemory, steps, position] = [0, true, [], 0];
    },

    rebase(source, replaced = false, measure) {
      requireDoc();
      const next = toAccess(source);
      if (replaced) {
        if (passwordOnceWritten) {
          docPassword = passwordOnceWritten.password;
          [pendingSecurity, passwordOnceWritten] = [undefined, null];
        }
        [base, baseSize, baseInMemory] = [next.access, next.access.size, next.inMemory];
        [steps, position, savedAt] = [[], 0, 0];
        // A rewritten file numbers its objects afresh, and layers are known by those numbers.
        layerChoices.clear();
      } else {
        if (next.access.size < baseSize) throw new Error("The file on disk is shorter than the document that you opened");
        base = next.access;
      }
      reload();
      return docInfo(measure);
    },

    renderPage(index, scale, area): RenderResult {
      // An engine that only draws has not measured every page, and need not: just this one.
      const d = requireDoc();
      const known = pageCache ? pageCache[index] : index >= 0 && index < d.countPages() ? pageSize(d, index) : undefined;
      const { width: w, height: h } = known ?? { width: 0, height: 0 };
      if (!w) throw new Error("The page number is out of range");
      const width = Math.max(1, Math.round(w * scale));
      const height = Math.max(1, Math.round(h * scale));
      const [left, top, right, bottom] = area
        ? [Math.max(0, area[0]), Math.max(0, area[1]), Math.min(width, area[2]), Math.min(height, area[3])]
        : [0, 0, width, height];
      if (right <= left || bottom <= top) throw new Error("The area to draw contains no part of the page");
      const list = displayList(index);
      // Draw onto an RGBA pixmap pre-filled with white so the result is fully
      // opaque and can be handed straight to canvas ImageData.
      const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [left, top, right, bottom], true);
      pixmap.clear(255);
      // The scale that makes the page exactly as many pixels as were asked for.
      const device = new mupdf.DrawDevice([width / w, 0, 0, height / h, 0, 0], pixmap);
      try {
        list.run(device, [1, 0, 0, 1, 0, 0]);
        device.close();
        // getPixels() is a view into WASM memory; copy it out before freeing.
        const pixels = new Uint8ClampedArray(pixmap.getPixels()).buffer;
        return { width: right - left, height: bottom - top, left, top, pixels };
      } finally {
        device.destroy();
        pixmap.destroy();
      }
    },

    rotatePages(indices, degrees) {
      return edit("Rotate pages", (d) => {
        for (const index of checkIndices(indices, d.countPages())) {
          const page = d.loadPage(index);
          const obj = page.getObject();
          const current = obj.getInheritable("Rotate");
          const base = current.isNumber() ? current.asNumber() : 0;
          obj.put("Rotate", (((base + degrees) % 360) + 360) % 360);
          page.destroy();
        }
      });
    },

    deletePages(indices) {
      return edit("Delete pages", (d) => {
        const targets = checkIndices(indices, d.countPages());
        if (targets.length >= d.countPages()) throw new Error("You cannot delete all the pages");
        for (const index of targets.reverse()) d.deletePage(index);
      }, true, true);
    },

    movePages(indices, to) {
      return edit("Move pages", (d) => {
        const count = d.countPages();
        const moving = checkIndices(indices, count);
        if (!Number.isInteger(to) || to < 0 || to > count) throw new Error("The page number is out of range");
        const staying = [];
        for (let i = 0; i < count; i++) if (!moving.includes(i)) staying.push(i);
        const slot = staying.filter((i) => i < to).length;
        d.rearrangePages([...staying.slice(0, slot), ...moving, ...staying.slice(slot)]);
      });
    },

    orderPages(order) {
      return edit("Sort pages", (d) => {
        const count = d.countPages();
        if (order.length !== count || new Set(order).size !== count || !order.every((i) => Number.isInteger(i) && i >= 0 && i < count)) {
          throw new Error("The new order must name each page one time");
        }
        d.rearrangePages(order);
      });
    },

    measureTilt(page) {
      const d = requireDoc();
      return measureTilt(ocr.grayPage(d, checkIndices([page], d.countPages())[0], TILT_PPI, MOST_TILT_PIXELS));
    },

    straightenPages(tilts) {
      // The sheets stay as they are: only what is on them turns.
      return edit("Straighten pages", (d) => organize.straightenPages(d, tilts), false);
    },

    insertPdf(bytes, at, password, bookmarks) {
      const source = openPdf(bytes, password);
      try {
        return edit("Insert pages", (d) => {
          if (!Number.isInteger(at) || at < 0 || at > d.countPages()) {
            throw new Error("The page number is out of range");
          }
          organize.appendDocument(d, source, at, { bookmarks: !!bookmarks, name: bookmarks?.name });
        });
      } finally {
        source.destroy();
      }
    },

    insertBlankPages(at, count, size) {
      return edit("Insert blank pages", (d) => organize.insertBlankPages(d, at, count, size));
    },

    replacePages(at, count, bytes, sourceFrom, password) {
      const source = openPdf(bytes, password);
      try {
        // The old content is still in the file until it is written out whole.
        return edit("Replace pages", (d) => organize.replacePages(d, at, count, source, sourceFrom), true, true);
      } finally {
        source.destroy();
      }
    },

    pageBoxes(page) {
      return organize.pageBoxes(requireDoc(), page);
    },

    cropPages(pages, margins) {
      return edit("Crop pages", (d) => organize.cropPages(d, pages, margins));
    },

    resizePages(pages, size, options) {
      return edit("Resize pages", (d) => organize.resizePages(d, pages, size, options));
    },

    labelRanges() {
      return organize.labelRanges(requireDoc());
    },

    setLabelRanges(ranges) {
      return edit("Number pages", (d) => organize.setLabelRanges(d, ranges), false);
    },

    pageLabels(from, count) {
      return organize.pageLabels(requireDoc(), from, count);
    },

    stamped() {
      return stamping.stamped(requireDoc());
    },

    // Taking one of these off is the point of the edit when the spec is null: the next save must really remove it.
    setHeaderFooter(spec) {
      return edit(spec ? "Header and footer" : "Remove header and footer", (d) => stamping.setHeaderFooter(d, spec), false, !spec);
    },

    setWatermark(spec) {
      return edit(spec ? "Watermark" : "Remove watermark", (d) => stamping.setWatermark(d, spec), false, !spec);
    },

    setBackground(spec) {
      return edit(spec ? "Background" : "Remove background", (d) => stamping.setBackground(d, spec), false, !spec);
    },

    splitPlan(by) {
      return organize.splitPlan(requireDoc(), by);
    },

    extractPart(part) {
      return organize.extractPart(requireDoc(), part);
    },

    exportImage(page, options) {
      // Taking the content out, in any form, is copying it.
      checkAllowed("copy");
      const d = requireDoc();
      return convert.exportImage(d, checkIndices([page], d.countPages())[0], options);
    },
    pagePictures(page) {
      // Taking the content out, in any form, is copying it.
      checkAllowed("copy");
      const d = requireDoc();
      return convert.pagePictures(d, checkIndices([page], d.countPages())[0]);
    },
    exportText(pages, options) {
      // Taking the content out, in any form, is copying it.
      checkAllowed("copy");
      const d = requireDoc();
      return convert.exportText(d, checkIndices(pages, d.countPages()), options);
    },
    pageLayout(page) {
      // Taking the content out, in any form, is copying it.
      checkAllowed("copy");
      const d = requireDoc();
      return layout.pageLayout(d, checkIndices([page], d.countPages())[0]);
    },
    exportWord(pages, options) {
      // Taking the content out, in any form, is copying it.
      checkAllowed("copy");
      const d = requireDoc();
      const numbers = checkIndices(pages, d.countPages());
      const body = layout.bodySize(d, numbers);
      return wordDocument(numbers.map((n) => layout.pageLayout(d, n, body)), numbers, options, body);
    },
    exportExcel(pages, options) {
      // Taking the content out, in any form, is copying it.
      checkAllowed("copy");
      const d = requireDoc();
      const numbers = checkIndices(pages, d.countPages());
      const body = layout.bodySize(d, numbers);
      return excelWorkbook(numbers.map((n) => layout.pageLayout(d, n, body)), numbers, options);
    },
    exportPowerPoint(pages, options) {
      // Taking the content out, in any form, is copying it.
      checkAllowed("copy");
      const d = requireDoc();
      const numbers = checkIndices(pages, d.countPages());
      if (options.slides === "pictures") {
        return powerPointPresentation(
          numbers.map((n) => {
            const { width, height } = pageSize(d, n);
            return { width, height, picture: { format: "png" as const, bytes: convert.exportImage(d, n, { format: "png", dpi: options.dpi ?? 150 }) } };
          }),
        );
      }
      const body = layout.bodySize(d, numbers);
      return powerPointPresentation(numbers.map((n) => ({ layout: layout.pageLayout(d, n, body) })));
    },
    ocrPlan(pages) {
      const d = requireDoc();
      return ocr.ocrPlan(d, checkIndices(pages, d.countPages()));
    },
    ocrInput(page, dpi) {
      const d = requireDoc();
      return ocr.ocrInput(d, checkIndices([page], d.countPages())[0], dpi);
    },
    pageAreaText(page, area) {
      const d = requireDoc();
      return ocr.areaText(d, checkIndices([page], d.countPages())[0], area);
    },
    areaImage(page, area, dpi) {
      const d = requireDoc();
      return ocr.areaImage(d, checkIndices([page], d.countPages())[0], area, dpi);
    },
    applyOcr(pages) {
      return edit("Recognize text", (d) => ocr.applyOcr(d, pages), false);
    },
    spaceUsed() {
      requireDoc();
      const copy = openAt(position);
      try {
        // Measured on the file as Save would write it now, not as it was opened.
        const bytes = toBytes(copy.saveToBuffer(SAVE_OPTIONS));
        const saved = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;
        try {
          return optimizing.spaceUsed(saved, bytes.length);
        } finally {
          saved.destroy();
        }
      } finally {
        copy.destroy();
      }
    },
    optimize(options) {
      requireDoc();
      // The smaller copy is a changed copy, and it would be written with the protection the file has now, not one still waiting to be saved.
      checkAllowed("content");
      if (pendingSecurity !== undefined) throw new Error("Save the document first. Its protection changed after the last save. Then create the smaller copy.");
      const measure = (bytes: Uint8Array) => {
        const d = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;
        try {
          return optimizing.spaceUsed(d, bytes.length);
        } finally {
          d.destroy();
        }
      };
      const plain = openAt(position);
      let before: import("./convert-types").SpaceUsed;
      try {
        // What Save would write now: the fair thing to hold the smaller file against.
        before = measure(toBytes(plain.saveToBuffer(SAVE_OPTIONS)));
      } finally {
        plain.destroy();
      }
      const copy = openAt(position);
      try {
        const { bytes, images, fonts } = optimizing.optimize(copy, options);
        return { bytes, before, after: measure(bytes), images, fonts };
      } finally {
        copy.destroy();
      }
    },
    checkStandard(standard) {
      requireDoc();
      const copy = openAt(position);
      try {
        return standards.checkStandard(copy, standard);
      } finally {
        copy.destroy();
      }
    },
    convertToStandard(options) {
      requireDoc();
      // These standards allow no protection, so the copy has none: that is for whoever may take the protection off.
      const now = securityNow();
      if (now.encrypted && !now.fullAccess) throw new Error("The document has protection. To create a copy without protection, type the permissions password (Protect > Protect with a password).");
      if (pendingSecurity !== undefined) throw new Error("Save the document first. Its protection changed after the last save.");
      const copy = openAt(position);
      try {
        // The copy is read back from where it lies, piece by piece: a large one would not fit in the engine's memory a second time.
        const reopen = (bytes: Uint8Array) => {
          const file = bytesAccess(bytes);
          const stream = new mupdf.Stream({ fileSize: () => file.size, read: (memory, offset, length, at) => file.read(memory, offset, length, at), close() {} });
          return mupdf.Document.openDocument(stream, "application/pdf").asPDF()!;
        };
        return standards.convertToStandard(copy, options, reopen);
      } finally {
        copy.destroy();
      }
    },
    pdfFromImages(images, options) {
      return convert.pdfFromImages(images, options);
    },

    extractPages(indices) {
      const d = requireDoc();
      const out = new mupdf.PDFDocument();
      try {
        const map = out.newGraftMap();
        for (const index of checkIndices(indices, d.countPages())) map.graftPage(-1, d, index);
        map.destroy();
        return toBytes(out.saveToBuffer(SAVE_OPTIONS));
      } finally {
        out.destroy();
      }
    },

    getAnnotations(index) {
      return withPage(index, (page, annots) => {
        const entries = readEntries(page.getObject());
        const replies = replyRoots(entries);
        return annots.filter((a) => a.getType() !== "Popup" && !replies.has(annotId(a))).map((a) => annotInfo(a, entries));
      });
    },

    setAuthor(name) {
      author = name;
    },

    comments(from, count) {
      const d = requireDoc();
      const end = Math.min(from + count, d.countPages());
      const found: PageComments[] = [];
      for (let index = Math.max(0, from); index < end; index++) {
        // Loading a page is slow, and most have no comments: look at the list first.
        const entries = readEntries(d.findPage(index));
        if (!entries.length) continue;
        const roots = replyRoots(entries);
        // A mark grouped with another is part of that one's comment, not one of its own:
        // the strike-out of a text replacement, under the caret that holds the new text.
        const partOf = new Map(entries.filter((e) => e.grouped && e.parent !== null).map((e) => [e.id, e.parent!]));
        const comments = withPage(index, (_page, annots) =>
          annots
            .filter((a) => entries.some((e) => e.id === annotId(a)) && !roots.has(annotId(a)) && !partOf.has(annotId(a)))
            .map((a): CommentInfo => ({ ...annotInfo(a, entries), replies: [] })),
        );
        const byId = new Map(comments.map((c) => [c.id, c]));
        for (const { id, object } of entries) {
          const root = roots.get(id) ?? -1;
          byId.get(partOf.get(root) ?? root)?.replies.push({
            id,
            author: textEntry(object, "T"),
            text: textEntry(object, "Contents"),
            created: dateEntry(object, "CreationDate"),
            modified: dateEntry(object, "M"),
          });
        }
        for (const comment of comments) comment.replies.sort((a, b) => writtenAt(a) - writtenAt(b));
        if (comments.length) found.push({ page: index, comments });
      }
      return found;
    },

    exportComments(format, fileName) {
      const d = requireDoc();
      return format === "fdf" ? exportFdf(d) : new TextEncoder().encode(exportXfdf(d, { fileName }));
    },

    importComments(bytes) {
      // FDF is written like a PDF and says so in its first bytes; anything else is taken for XFDF.
      const fdf = String.fromCharCode(...bytes.subarray(0, 1024)).includes("%FDF");
      let result: ImportResult = { added: 0, fieldsSet: 0, skipped: [] };
      const info = edit(
        "Import comments",
        (d) => {
          result = fdf ? importFdf(d, bytes) : importXfdf(d, new TextDecoder().decode(bytes));
          // Nothing taken in: no undo step for it.
          if (!result.added && !result.fieldsSet) {
            throw new Error(`Nothing in that file could be added${result.skipped.length ? `: ${result.skipped[0]}` : ": it has no comments or form values"}`);
          }
        },
        false,
      );
      return { info, ...result };
    },

    addReply(index, id, text) {
      return edit(
        "Add reply",
        (d) =>
          withPage(index, (page, annots) => {
            const parent = findAnnot(annots, id);
            if (!readEntries(page.getObject()).some((e) => e.id === id)) throw new Error("You cannot reply to that item");
            const reply = createAnnot(page, "Text");
            try {
              reply.setRect(parent.getBounds());
              reply.setContents(text);
              const { IS_HIDDEN, IS_PRINT, IS_NO_ZOOM, IS_NO_ROTATE } = mupdf.PDFAnnotation;
              reply.setFlags(IS_HIDDEN | IS_PRINT | IS_NO_ZOOM | IS_NO_ROTATE);
              const object = reply.getObject();
              object.put("IRT", d.newIndirect(id));
              object.put("RT", "R");
              reply.update();
            } finally {
              reply.destroy();
            }
          }),
        false,
      );
    },

    updateReply(index, replyId, text) {
      return editReply("Edit reply", index, replyId, (reply, _entry, _entries, page) => {
        reply.setContents(text);
        changed(page, reply);
      });
    },

    deleteReply(index, replyId) {
      return editReply("Delete reply", index, replyId, (reply, entry, entries, page) => {
        for (const other of entries) {
          if (other.parent === replyId) other.object.put("IRT", requireDoc().newIndirect(entry.parent!));
        }
        page.deleteAnnotation(reply);
      });
    },

    addAnnotation(index, spec) {
      return edit(
        `Add ${spec.type}`,
        (d) =>
          withPage(index, (page) => {
            const annot = createAnnot(page, pdfType(spec));
            try {
              switch (spec.type) {
                case "Highlight":
                case "Underline":
                case "StrikeOut":
                case "Squiggly":
                  annot.setQuadPoints(spec.quads);
                  annot.setColor(spec.color);
                  break;
                case "Ink":
                  annot.setInkList(spec.strokes);
                  annot.setColor(spec.color);
                  annot.setBorderWidth(spec.width);
                  break;
                case "Square":
                case "Circle":
                  annot.setRect(spec.rect);
                  annot.setColor(spec.color);
                  annot.setBorderWidth(spec.width);
                  break;
                case "Line":
                  annot.setLine(spec.from, spec.to);
                  annot.setColor(spec.color);
                  annot.setBorderWidth(spec.width);
                  annot.setLineEndingStyles("None", spec.arrow ? "OpenArrow" : "None");
                  break;
                case "FreeText":
                  annot.setRect(spec.rect);
                  annot.setContents(spec.text);
                  annot.setDefaultAppearance("Helv", spec.fontSize, spec.color);
                  break;
                case "Text":
                  annot.setRect([spec.at[0], spec.at[1], spec.at[0] + 20, spec.at[1] + 20]);
                  annot.setContents(spec.text);
                  annot.setColor(spec.color);
                  break;
                case "Stamp": {
                  const image = new mupdf.Image(spec.image);
                  annot.setRect(spec.rect);
                  annot.setStampImage(image);
                  image.destroy();
                  break;
                }
                case "Polygon":
                case "PolyLine":
                  makePolygon(annot, spec);
                  break;
                case "Callout":
                  makeCallout(annot, spec);
                  break;
                case "Caret":
                  makeCaret(annot, spec.at, spec.text, spec.color);
                  break;
                case "Replace": {
                  const caret = createAnnot(page, "Caret");
                  try {
                    makeReplace(d, annot, caret, spec);
                    redraw(mupdf, page, caret, true);
                  } finally {
                    caret.destroy();
                  }
                  break;
                }
                case "NamedStamp":
                  annot.setRect(spec.rect);
                  annot.setIcon(spec.name);
                  break;
                case "FileAttachment":
                  makeFileAttachment(mupdf, d, page, annot, spec);
                  break;
                case "Measure":
                  makeMeasure(d, page, annot, spec);
                  break;
              }
              redraw(mupdf, page, annot, spec.type !== "Stamp");
            } finally {
              annot.destroy();
            }
          }),
        false,
      );
    },

    moveAnnotation(index, id, dx, dy) {
      return edit(
        "Move annotation",
        () =>
          withPage(index, (page, annots) => {
            const annot = findAnnot(annots, id);
            if (annot.hasInkList()) {
              annot.setInkList(annot.getInkList().map((s) => s.map(([x, y]) => [x + dx, y + dy])));
            } else if (annot.hasLine()) {
              const [a, b] = annot.getLine();
              annot.setLine([a[0] + dx, a[1] + dy], [b[0] + dx, b[1] + dy]);
            } else if (annot.hasVertices()) {
              annot.setVertices(annot.getVertices().map(([x, y]) => [x + dx, y + dy]));
            } else if (changeCallout(page, annot, (points) => points.map(([x, y]) => [x + dx, y + dy]))) {
              // Its box and line have moved together.
            } else if (changeScreenRect(page, annot, (points) => points.map(([x, y]) => [x + dx, y + dy]))) {
              // A clip's frame, which MuPDF will not move.
            } else if (annot.hasRect() && !annot.hasQuadPoints()) {
              const [x0, y0, x1, y1] = annot.getRect();
              annot.setRect([x0 + dx, y0 + dy, x1 + dx, y1 + dy]);
            } else {
              throw new Error("You cannot move this kind of comment");
            }
            changed(page, annot);
          }),
        false,
      );
    },

    updateAnnotation(index, id, patch) {
      return edit(
        "Edit annotation",
        (d) =>
          withPage(index, (page, annots) => {
            const annot = findAnnot(annots, id);
            if (patch.text !== undefined) annot.setContents(patch.text);
            if (patch.color) {
              if (annot.getType() === "FreeText") {
                const { font, size } = annot.getDefaultAppearance();
                annot.setDefaultAppearance(font, size, patch.color);
              } else {
                annot.setColor(patch.color);
              }
            }
            if (patch.opacity !== undefined) annot.setOpacity(Math.min(Math.max(patch.opacity, 0), 1));
            if (patch.borderWidth !== undefined) {
              if (!annot.hasBorder()) throw new Error("This kind of comment has no border");
              annot.setBorderWidth(Math.max(0, patch.borderWidth));
            }
            if (patch.fill !== undefined) {
              if (annot.getType() === "FreeText") annot.setColor(patch.fill ?? []);
              else if (annot.hasInteriorColor()) annot.setInteriorColor(patch.fill ?? []);
              else if (patch.fill) throw new Error("You cannot fill this kind of comment");
            }
            if (patch.author !== undefined) putText(d, annot.getObject(), "T", patch.author);
            if (patch.subject !== undefined) putText(d, annot.getObject(), "Subj", patch.subject);
            changed(page, annot);
          }),
        false,
      );
    },

    deleteAnnotation(index, id) {
      return edit(
        "Delete annotation",
        () =>
          withPage(index, (page, annots) => {
            findAnnot(annots, id);
            for (const gone of deletedWith(readEntries(page.getObject()), id)) page.deleteAnnotation(findAnnot(annots, gone));
          }),
        false,
      );
    },

    resizeAnnotation(index, id, sx, sy) {
      if (!(sx > 0 && sy > 0)) throw new Error("The size is incorrect");
      return edit(
        "Resize annotation",
        () =>
          withPage(index, (page, annots) => {
            const annot = findAnnot(annots, id);
            if (annot.hasInkList()) {
              const strokes = annot.getInkList();
              const all = strokes.flat();
              annot.setInkList(strokes.map((stroke) => scalePoints(stroke, all, sx, sy)));
            } else if (annot.hasLine()) {
              const line = annot.getLine();
              const [a, b] = scalePoints(line, line, sx, sy);
              annot.setLine(a, b);
            } else if (annot.hasVertices()) {
              const vertices = annot.getVertices();
              annot.setVertices(scalePoints(vertices, vertices, sx, sy));
            } else if (changeCallout(page, annot, (points) => scalePoints(points, points, sx, sy))) {
              // Its box and line have been scaled together.
            } else if (changeScreenRect(page, annot, ([a, b]) => [a, [a[0] + (b[0] - a[0]) * sx, a[1] + (b[1] - a[1]) * sy]])) {
              // A clip's frame, which MuPDF will not resize.
            } else if (annot.hasRect() && !annot.hasQuadPoints()) {
              const [x0, y0, x1, y1] = annot.getRect();
              annot.setRect([x0, y0, x0 + (x1 - x0) * sx, y0 + (y1 - y0) * sy]);
            } else {
              throw new Error("You cannot resize this kind of comment");
            }
            remeasure(page, annot);
            changed(page, annot);
          }),
        false,
      );
    },

    getFields(index) {
      return withWidgets(index, (widgets) => widgets.map(fieldInfo));
    },

    setFieldValue(index, id, value) {
      return editField("Fill in field", index, id, (widget) => {
        if (widget.isText()) {
          // Refused with the reason when the field's format or range does not allow it.
          // The field's own scripts may change the value on its way in.
          widget.setTextValue(formRun.checkBeforeSet(requireDoc(), widget.getName(), value));
        } else if (widget.isChoice()) widget.setChoiceValue(formRun.checkBeforeSet(requireDoc(), widget.getName(), value));
        else throw new Error("You cannot type in this kind of form field");
      });
    },

    toggleField(index, id) {
      return editField(
        "Check field",
        index,
        id,
        (widget) => {
          if (!widget.isCheckbox() && !widget.isRadioButton()) {
            throw new Error("You cannot select this kind of form field");
          }
          widget.toggle();
        },
        // The click's own script is part of the same step.
        () => afterToggle(context, index, id),
      );
    },

    flatten() {
      return edit("Flatten", (d) => d.bake(true, true), true, true);
    },

    formFields: (page) => formEdit.formFields(requireDoc(), page),
    allFields: () => formEdit.allFields(requireDoc()),

    addFields(page, items) {
      let ids: number[] = [];
      const info = editForm("Add form field", (d) => {
        ids = formEdit.addFields(d, page, items);
      });
      return { info, ids };
    },

    updateFields(page, changes) {
      if (!changes.length) throw new Error("The request has no change");
      const moves = changes.every((c) => Object.keys(c.patch).every((k) => k === "bounds"));
      const scripts = changes.some((c) => "format" in c.patch || "calculation" in c.patch || "name" in c.patch || "defaultValue" in c.patch);
      return editForm(
        moves ? "Move form field" : "Change form field",
        (d) => {
          for (const { id, patch } of changes) formEdit.updateField(d, page, id, patch);
        },
        scripts,
      );
    },

    deleteFields(page, ids) {
      return editForm("Delete form field", (d) => formEdit.deleteFields(d, page, ids), true);
    },

    duplicateFields(page, ids, offset) {
      let made: number[] = [];
      const info = editForm("Duplicate form field", (d) => {
        const fields = formEdit.formFields(d, page);
        const { width, height } = pageSize(d, page);
        for (const id of ids) {
          const from = fields.find((f) => f.id === id);
          if (!from) throw new Error("That form field no longer exists");
          const [x0, y0, x1, y1] = from.bounds;
          // Kept on the page, however near the edge the original is.
          const dx = Math.max(-x0, Math.min(offset[0], width - x1));
          const dy = Math.max(-y0, Math.min(offset[1], height - y1));
          // A radio button's copy joins its group; any other copy is a field of its own, under a made-up name.
          const { id: _id, type, tabIndex: _tab, value: _value, on: _on, bounds: _bounds, name, exportValue: _export, ...props } = from;
          const [copy] = formEdit.addFields(d, page, [
            { type, bounds: [x0 + dx, y0 + dy, x1 + dx, y1 + dy], props: { ...props, ...(type === "radio" ? { name } : {}) } },
          ]);
          made.push(copy);
        }
      });
      return { info, ids: made };
    },

    tabOrder: (page) => formEdit.tabOrder(requireDoc(), page),
    setTabOrder: (page, order, ids) => editForm("Change tab order", (d) => formEdit.setTabOrder(d, page, order, ids)),
    calculationOrder: () => formEdit.calculationOrder(requireDoc()),
    setCalculationOrder: (names) => editForm("Change calculation order", (d) => formEdit.setCalculationOrder(d, names), true),
    detectFields: (page) => detect.detectFields(requireDoc(), page),
    formatSample: (format, value) => formatValue(format, value).text,

    formDataSummary: () => formData.formDataSummary(requireDoc()).map(({ name, values }) => ({ name, values })),
    exportFormData: (format, fileName) => formData.exportFormData(requireDoc(), format, fileName),

    importFormData(bytes, fileName) {
      let result: FormImportResult = { set: 0, skipped: [] };
      const info = edit(
        "Import form data",
        (d) => {
          result = formData.importFormData(d, bytes, fileName);
          // Nothing taken in: no undo step for it.
          if (!result.set) throw new Error(`No field was filled in${result.skipped.length ? `: ${result.skipped[0]}` : ": the file names no field of this form"}`);
          afterFormChange(d);
        },
        false,
      );
      return { info, ...result };
    },

    resetForm() {
      return edit(
        "Reset form",
        (d) => {
          if (!formData.resetForm(d)) throw new Error("Every field already has its default value");
          afterFormChange(d);
        },
        false,
      );
    },

    selectText(index, from, to) {
      if (textCache?.index !== index) {
        dropCaches(false);
        const page = requireDoc().loadPage(index);
        try {
          textCache = { index, text: page.toStructuredText("preserve-whitespace") };
        } finally {
          page.destroy();
        }
      }
      const { text } = textCache;
      return { quads: text.highlight(from, to), text: text.copy(from, to) };
    },

    getTextLines(index) {
      const page = requireDoc().loadPage(index);
      try {
        return texts().readLines(page).map(texts().toPublic);
      } finally {
        page.destroy();
      }
    },

    replaceTextLine(index, line, parts) {
      return edit("Edit text", (d) => withPage(index, (page) => texts().replaceLine(d, page, line, parts)), false);
    },

    getParagraphs(index) {
      const page = requireDoc().loadPage(index);
      try {
        return texts().readParagraphs(page).map(texts().paragraphToPublic);
      } finally {
        page.destroy();
      }
    },

    replaceParagraph(index, paragraph, parts) {
      return edit(
        "Edit paragraph",
        (d) => withPage(index, (page) => texts().replaceParagraph(d, page, paragraph, parts)),
        false,
      );
    },

    addText(index, box, text, style) {
      return edit("Add text", (d) => withPage(index, (page) => texts().addText(d, page, box, text, style)), false);
    },

    setParagraphBox(index, paragraph, box) {
      return edit("Move text", (d) => withPage(index, (page) => texts().setParagraphBox(d, page, paragraph, box)), false);
    },

    replaceText(query, replacement, options, pages, only) {
      const result: ReplaceResult = { replaced: 0, skipped: [] };
      const info = edit(
        "Replace text",
        (d) => {
          for (const index of pages) {
            withPage(index, (page) => {
              const done = texts().replaceInPage(d, page, query, replacement, options, only === undefined ? undefined : { only }, index);
              result.replaced += done.replaced;
              for (const skipped of done.skipped) result.skipped.push({ page: index, ...skipped });
            });
          }
          // Nothing changed: no undo step for it.
          if (!result.replaced) {
            const first = result.skipped[0];
            throw new Error(first ? `The program replaced no text. Page ${first.page + 1}: “${first.match}”. ${first.reason}` : "The program found no text to replace");
          }
        },
        false,
      );
      return { info, ...result };
    },

    pageObjects: (index) => objects.pageObjects(requireDoc(), index),
    transformObject: (index, object, matrix) => edit("Move object", (d) => objects.transformObject(d, index, object, matrix), false),
    deleteObject: (index, object) => edit("Delete object", (d) => objects.deleteObject(d, index, object), false, true),
    replaceImage: (index, object, bytes) => edit("Replace picture", (d) => objects.replaceImage(d, index, object, bytes), false, true),
    cropImage: (index, object, crop) => edit("Crop picture", (d) => objects.cropImage(d, index, object, crop), false),
    addImage: (index, bytes, bounds) => edit("Add picture", (d) => objects.addImage(d, index, bytes, bounds), false),
    objectPicture: (index, object) => objects.objectPicture(requireDoc(), index, object),
    orderObject: (index, object, to) =>
      edit("Reorder object", (d) => (to === "front" ? objects.bringToFront : objects.sendToBack)(d, index, object), false),

    outline: () => outline(requireDoc()),
    links: (index) => links(requireDoc(), index),
    editableLinks: (index) => navEdit.editableLinks(requireDoc(), index),
    addLink: (index, bounds, target) => edit("Add link", (d) => navEdit.addLink(d, index, bounds, target), false),
    updateLink: (index, link, patch) => edit("Change link", (d) => navEdit.updateLink(d, index, link, patch), false),
    deleteLink: (index, link) => edit("Delete link", (d) => navEdit.deleteLink(d, index, link), false, true),
    addBookmark: (parent, at, item) => edit("Add bookmark", (d) => navEdit.addBookmark(d, parent, at, item), false),
    updateBookmark: (path, patch) => edit("Change bookmark", (d) => navEdit.updateBookmark(d, path, patch), false),
    moveBookmark: (path, toParent, at) => edit("Move bookmark", (d) => navEdit.moveBookmark(d, path, toParent, at), false),
    deleteBookmark: (path) => edit("Delete bookmark", (d) => navEdit.deleteBookmark(d, path), false, true),
    properties: () => properties(requireDoc()),
    searchPages: (query, options, from, count) => searchPages(requireDoc(), query, options, from, count),
    attachments: () => attachments(requireDoc()),
    attachmentBytes: (id) => attachmentBytes(requireDoc(), id),
    layers: () => layers(requireDoc()),
    setLayerVisible(id, visible) {
      const all = setLayerVisible(requireDoc(), id, visible);
      // Showing one of an either-or set hides the others: remember every layer's state as it now is.
      for (const layer of all) layerChoices.set(layer.id, layer.visible);
      // Pictures and text read before the change show the layers as they were.
      dropCaches(false);
      return all;
    },

    addFallbackFont(name, bytes, index) {
      texts().addFallbackFont(name, bytes, index);
    },

    sections(from) {
      return steps.slice(from).map((s) => s.bytes);
    },

    blocksRead: () => [],

    follow(keep, added, at) {
      requireDoc();
      steps.length = Math.min(keep, steps.length);
      for (const bytes of added) steps.push({ id: nextStepId++, name: "", section: null, bytes, xref: 0, leavesTraces: false });
      position = Math.min(at, steps.length);
      reload();
    },

    undo() {
      requireDoc();
      if (position > 0) {
        position--;
        reload();
      }
      return docInfo();
    },

    redo() {
      requireDoc();
      if (position < steps.length) {
        position++;
        reload();
      }
      return docInfo();
    },

    save(options = {}): SaveResult {
      requireDoc();
      subsetOnSave ||= texts().takeSubsetFlag();
      const current = steps.slice(0, position);
      const secure = pendingSecurity !== undefined;
      const rewrite = !!options.optimize || secure || current.some((s) => s.leavesTraces);
      // The open document is never the one written: a second copy of it is
      // loaded for that, so writing cannot disturb the one being edited.
      const copy = openAt(position);
      let result: Omit<SaveResult, "info">;
      let after: (() => void) | undefined;
      try {
        // A system font embedded for new text is many megabytes until it is
        // cut down to the glyphs actually used.
        if (subsetOnSave) copy.subsetFonts();
        // A signed file is added to and never rewritten, unless something has to be gone from it for good.
        const whole = rewrite || (baseInMemory && !isSigned(copy));
        if (whole) {
          // Garbage collection matters: without it, deleted pages would
          // still be recoverable from the saved file.
          const options = secure ? `${SAVE_OPTIONS},${security.saveOptions(pendingSecurity!)}` : SAVE_OPTIONS;
          const bytes = toBytes(copy.saveToBuffer(options));
          result = { bytes, reread: baseInMemory ? "none" : "replaced" };
          if (secure) {
            const password = pendingSecurity ? pendingSecurity.permissionsPassword || pendingSecurity.openPassword || undefined : undefined;
            if (baseInMemory) after = () => restart(bytes, password);
            else passwordOnceWritten = { password };
          }
        } else if (baseInMemory) {
          const sections = current.map((s) => s.section!);
          const subset = subsetOnSave ? changesOf(copy) : null;
          if (subset?.length) sections.push(readSection(subset));
          const tail = sections.length ? writeSection(sections, baseSize, sections[0].prev).bytes : new Uint8Array();
          const bytes = new Uint8Array(baseSize + tail.length);
          base.read(bytes, 0, baseSize, 0);
          bytes.set(tail, baseSize);
          result = { bytes, reread: "none" };
        } else {
          // Everything done since the file was opened, as one section to go
          // straight after the original bytes.
          const sections = current.map((s) => s.section!);
          const subset = subsetOnSave ? changesOf(copy) : null;
          if (subset?.length) sections.push(readSection(subset));
          // The first section was made from the file as opened, so it names that file's index.
          const tail = sections.length ? writeSection(sections, baseSize, sections[0].prev).bytes : new Uint8Array();
          result = { append: { offset: baseSize, tail }, reread: "same" };
        }
      } finally {
        copy.destroy();
      }
      savedAt = position;
      after?.();
      return { ...result, info: docInfo() };
    },
  };

  return api;
}
