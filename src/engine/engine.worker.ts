/// MuPDF-backed implementation of EngineApi. Runs in a Web Worker so that
/// parsing and rendering never block the UI thread.
import type * as MuPDF from "mupdf";
import {
  PASSWORD_REQUIRED,
  type AnnotInfo,
  type DocInfo,
  type EngineApi,
  type EngineRequest,
  type EngineResponse,
  type FieldInfo,
  type FieldKind,
  type Point,
  type PageInfo,
  type RenderResult,
  type Rgb,
  type SaveResult,
} from "./types";
import { createTextEditor } from "./text-edit";

// Loaded lazily (not as a static import) so the message handler below is
// installed before mupdf's top-level await on its WASM binary resolves.
const mupdfReady: Promise<typeof MuPDF> = import("mupdf");

// garbage=4 also merges identical objects, such as a replacement font that
// ended up in the document more than once. Object streams pack the file's
// structure compactly; without them a saved file can outgrow its original.
const SAVE_OPTIONS = "garbage=4,compress=yes,objstms=yes";

let mupdf: typeof MuPDF;
let textEditor: ReturnType<typeof createTextEditor> | null = null;
const texts = () => (textEditor ??= createTextEditor(mupdf));
let doc: MuPDF.PDFDocument | null = null;
/** Kept so an encrypted document can be reloaded after a save. */
let docPassword: string | undefined;
/** Where in the undo history the document matched the file; -1 once that point is gone. */
let savedAt = 0;
/** Set once a large font has been embedded, so every save subsets fonts. */
let subsetOnSave = false;
/** Page sizes, recomputed only after something that can change them. */
let pageCache: PageInfo[] | null = null;
/** Extracted text of the page most recently used for text selection. */
let textCache: { index: number; text: MuPDF.StructuredText } | null = null;

function dropCaches(pagesToo: boolean) {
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

function openPdf(bytes: Uint8Array, password?: string): MuPDF.PDFDocument {
  const opened = mupdf.Document.openDocument(bytes, "application/pdf");
  const pdf = opened.asPDF();
  if (!pdf) {
    opened.destroy();
    throw new Error("Only PDF files are supported");
  }
  if (pdf.needsPassword() && !pdf.authenticatePassword(password ?? "")) {
    pdf.destroy();
    throw new Error(PASSWORD_REQUIRED);
  }
  return pdf;
}

function docInfo(): DocInfo {
  const d = requireDoc();
  if (!pageCache) {
    pageCache = [];
    const count = d.countPages();
    for (let i = 0; i < count; i++) {
      const page = d.loadPage(i);
      const [x0, y0, x1, y1] = page.getBounds();
      pageCache.push({ width: x1 - x0, height: y1 - y0 });
      page.destroy();
    }
  }
  return {
    pages: pageCache,
    title: d.getMetaData("info:Title") || undefined,
    canUndo: d.canUndo(),
    canRedo: d.canRedo(),
    dirty: d.getJournal().position !== savedAt,
  };
}

/**
 * Run an edit as a single undo step. `changesPages` is false for edits that
 * cannot add, remove, reorder or resize pages.
 */
function edit(name: string, run: (d: MuPDF.PDFDocument) => void, changesPages = true): DocInfo {
  const d = requireDoc();
  dropCaches(changesPages);
  // An edit made after undoing past the last save discards the steps that
  // led back to the saved state.
  if (d.getJournal().position < savedAt) savedAt = -1;
  d.beginOperation(name);
  try {
    run(d);
    d.endOperation();
  } catch (err) {
    d.abandonOperation();
    textEditor?.reset();
    throw err;
  }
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
  if (!annot) throw new Error("That annotation no longer exists");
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
const TEXT_TYPES = ["FreeText", "Text"];

function annotInfo(annot: MuPDF.PDFAnnotation): AnnotInfo {
  const type = annot.getType();
  const color = type === "FreeText" ? annot.getDefaultAppearance().color : annot.getColor();
  return {
    id: annotId(annot),
    type,
    bounds: annot.getBounds(),
    contents: annot.getContents(),
    color: toRgb(color),
    movable: !MARKUP_TYPES.includes(type),
    hasText: TEXT_TYPES.includes(type),
    resizable: !MARKUP_TYPES.includes(type) && type !== "Text",
    keepAspect: type === "Ink" || type === "Stamp",
  };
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

function editField(name: string, index: number, id: number, run: (widget: MuPDF.PDFWidget) => void) {
  return edit(
    name,
    () =>
      withWidgets(index, (widgets) => {
        const widget = widgets.find((w) => annotId(w) === id);
        if (!widget) throw new Error("That form field no longer exists");
        if (widget.isReadOnly()) throw new Error("That form field is read-only");
        run(widget);
        // Changing one widget can change others (radio groups, shared names).
        for (const w of widgets) w.update();
      }),
    false,
  );
}

/** Scale points about the top-left corner of their bounding box. */
function scalePoints(points: Point[], all: Point[], sx: number, sy: number): Point[] {
  const x0 = Math.min(...all.map((p) => p[0]));
  const y0 = Math.min(...all.map((p) => p[1]));
  return points.map(([x, y]) => [x0 + (x - x0) * sx, y0 + (y - y0) * sy]);
}

function checkIndices(indices: number[], count: number): number[] {
  const unique = [...new Set(indices)].sort((a, b) => a - b);
  if (!unique.length) throw new Error("No pages given");
  if (unique.some((i) => !Number.isInteger(i) || i < 0 || i >= count)) {
    throw new Error("Page number out of range");
  }
  return unique;
}

/**
 * A copy of the whole document, made without writing the original: everything
 * reachable from its catalog and information dictionary.
 */
function copyOf(d: MuPDF.PDFDocument): MuPDF.PDFDocument {
  const out = new mupdf.PDFDocument();
  const map = out.newGraftMap();
  try {
    const from = d.getTrailer();
    const to = out.getTrailer();
    to.put("Root", map.graftObject(from.get("Root")));
    const info = from.get("Info");
    if (!info.isNull()) to.put("Info", map.graftObject(info));
  } catch (err) {
    out.destroy();
    throw err;
  } finally {
    map.destroy();
  }
  return out;
}

function toBytes(buffer: MuPDF.Buffer): Uint8Array {
  const bytes = buffer.asUint8Array().slice();
  buffer.destroy();
  return bytes;
}

const api: EngineApi = {
  open(bytes, password) {
    const pdf = openPdf(bytes, password);
    api.close();
    pdf.enableJournal();
    doc = pdf;
    docPassword = password;
    savedAt = 0;
    subsetOnSave = false;
    return docInfo();
  },

  close() {
    dropCaches(true);
    doc?.destroy();
    doc = null;
    docPassword = undefined;
  },

  renderPage(index, scale): RenderResult {
    const page = requireDoc().loadPage(index);
    const [x0, y0, x1, y1] = page.getBounds();
    const width = Math.max(1, Math.round((x1 - x0) * scale));
    const height = Math.max(1, Math.round((y1 - y0) * scale));
    // Draw onto an RGBA pixmap pre-filled with white so the result is fully
    // opaque and can be handed straight to canvas ImageData.
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], true);
    pixmap.clear(255);
    const device = new mupdf.DrawDevice([scale, 0, 0, scale, -x0 * scale, -y0 * scale], pixmap);
    try {
      page.run(device, [1, 0, 0, 1, 0, 0]);
      device.close();
      // getPixels() is a view into WASM memory; copy it out before freeing.
      const pixels = new Uint8ClampedArray(pixmap.getPixels()).buffer;
      return { width, height, pixels };
    } finally {
      device.destroy();
      pixmap.destroy();
      page.destroy();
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
      if (targets.length >= d.countPages()) throw new Error("Cannot delete every page");
      for (const index of targets.reverse()) d.deletePage(index);
    });
  },

  movePages(indices, to) {
    return edit("Move pages", (d) => {
      const count = d.countPages();
      const moving = checkIndices(indices, count);
      if (!Number.isInteger(to) || to < 0 || to > count) throw new Error("Page number out of range");
      const staying = [];
      for (let i = 0; i < count; i++) if (!moving.includes(i)) staying.push(i);
      const slot = staying.filter((i) => i < to).length;
      d.rearrangePages([...staying.slice(0, slot), ...moving, ...staying.slice(slot)]);
    });
  },

  insertPdf(bytes, at, password) {
    const source = openPdf(bytes, password);
    try {
      return edit("Insert pages", (d) => {
        if (!Number.isInteger(at) || at < 0 || at > d.countPages()) {
          throw new Error("Page number out of range");
        }
        // A graft map copies shared resources (fonts, images) only once.
        const map = d.newGraftMap();
        const count = source.countPages();
        for (let i = 0; i < count; i++) map.graftPage(at + i, source, i);
        map.destroy();
      });
    } finally {
      source.destroy();
    }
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
    return withPage(index, (_page, annots) =>
      annots.filter((a) => a.getType() !== "Popup").map(annotInfo),
    );
  },

  addAnnotation(index, spec) {
    return edit(
      `Add ${spec.type}`,
      () =>
        withPage(index, (page) => {
          const annot = page.createAnnotation(spec.type);
          try {
            switch (spec.type) {
              case "Highlight":
              case "Underline":
              case "StrikeOut":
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
            }
            annot.update();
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
        withPage(index, (_page, annots) => {
          const annot = findAnnot(annots, id);
          if (annot.hasInkList()) {
            annot.setInkList(annot.getInkList().map((s) => s.map(([x, y]) => [x + dx, y + dy])));
          } else if (annot.hasLine()) {
            const [a, b] = annot.getLine();
            annot.setLine([a[0] + dx, a[1] + dy], [b[0] + dx, b[1] + dy]);
          } else if (annot.hasVertices()) {
            annot.setVertices(annot.getVertices().map(([x, y]) => [x + dx, y + dy]));
          } else if (annot.hasRect() && !annot.hasQuadPoints()) {
            const [x0, y0, x1, y1] = annot.getRect();
            annot.setRect([x0 + dx, y0 + dy, x1 + dx, y1 + dy]);
          } else {
            throw new Error("This kind of annotation cannot be moved");
          }
          annot.update();
        }),
      false,
    );
  },

  updateAnnotation(index, id, patch) {
    return edit(
      "Edit annotation",
      () =>
        withPage(index, (_page, annots) => {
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
          annot.update();
        }),
      false,
    );
  },

  deleteAnnotation(index, id) {
    return edit(
      "Delete annotation",
      () => withPage(index, (page, annots) => page.deleteAnnotation(findAnnot(annots, id))),
      false,
    );
  },

  resizeAnnotation(index, id, sx, sy) {
    if (!(sx > 0 && sy > 0)) throw new Error("Invalid size");
    return edit(
      "Resize annotation",
      () =>
        withPage(index, (_page, annots) => {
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
          } else if (annot.hasRect() && !annot.hasQuadPoints()) {
            const [x0, y0, x1, y1] = annot.getRect();
            annot.setRect([x0, y0, x0 + (x1 - x0) * sx, y0 + (y1 - y0) * sy]);
          } else {
            throw new Error("This kind of annotation cannot be resized");
          }
          annot.update();
        }),
      false,
    );
  },

  getFields(index) {
    return withWidgets(index, (widgets) => widgets.map(fieldInfo));
  },

  setFieldValue(index, id, value) {
    return editField("Fill in field", index, id, (widget) => {
      if (widget.isText()) widget.setTextValue(value);
      else if (widget.isChoice()) widget.setChoiceValue(value);
      else throw new Error("This kind of form field cannot be typed into");
    });
  },

  toggleField(index, id) {
    return editField("Check field", index, id, (widget) => {
      if (!widget.isCheckbox() && !widget.isRadioButton()) {
        throw new Error("This kind of form field cannot be checked");
      }
      widget.toggle();
    });
  },

  flatten() {
    return edit("Flatten", (d) => d.bake(true, true));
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

  addFallbackFont(name, bytes, index) {
    texts().addFallbackFont(name, bytes, index);
  },

  undo() {
    const d = requireDoc();
    dropCaches(true);
    if (d.canUndo()) d.undo();
    return docInfo();
  },

  redo() {
    const d = requireDoc();
    dropCaches(true);
    if (d.canRedo()) d.redo();
    return docInfo();
  },

  save(): SaveResult {
    const d = requireDoc();
    subsetOnSave ||= texts().takeSubsetFlag();
    // The open document is never written: MuPDF's undo history goes wrong
    // once it has been. An encrypted document is the exception, because a
    // copy cannot carry the encryption over.
    const encrypted = !d.getTrailer().get("Encrypt").isNull();
    const copy = encrypted ? openPdf(toBytes(d.saveToBuffer("")), docPassword) : copyOf(d);
    let bytes: Uint8Array;
    try {
      // A system font embedded for new text is many megabytes until it is
      // cut down to the glyphs actually used.
      if (subsetOnSave) copy.subsetFonts();
      // Garbage collection matters: without it, deleted pages would still be
      // recoverable from the saved file.
      bytes = toBytes(copy.saveToBuffer(SAVE_OPTIONS));
    } finally {
      copy.destroy();
    }
    if (encrypted) {
      // Continue from a fresh load of what was written, with no history.
      const reloaded = openPdf(bytes, docPassword);
      reloaded.enableJournal();
      dropCaches(true);
      d.destroy();
      doc = reloaded;
      savedAt = 0;
      subsetOnSave = false;
    } else {
      savedAt = d.getJournal().position;
    }
    return { bytes, info: docInfo() };
  },
};

const post = (self as unknown as Worker).postMessage.bind(self);

self.onmessage = async (event: MessageEvent<EngineRequest>) => {
  const { id, method, args } = event.data;
  let response: EngineResponse;
  const transfer: Transferable[] = [];
  try {
    mupdf ??= await mupdfReady;
    const result = (api[method] as (...a: unknown[]) => unknown)(...args);
    if (method === "renderPage") transfer.push((result as RenderResult).pixels);
    response = { id, ok: true, result };
  } catch (err) {
    response = { id, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  post(response, transfer);
};
