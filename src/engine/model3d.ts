/// Model3d: the engine's part of 3D models: the U3D and PRC models a document carries, their views, and adding new ones.
///
/// A model sits on a page as an annotation, either the plain kind (Subtype
/// 3D, whose 3DD entry is the model's stream and holds the list of views) or
/// the newer RichMedia kind (whose content names the model as an embedded
/// file, with the views beside it). Both are read; new models are written the
/// plain way, which every reader of 3D PDFs understands.
import type * as MuPDF from "mupdf";
import { viewOfBox } from "../model3d/camera";
import { readModel } from "../model3d/read";
import { sceneBox } from "../model3d/scene";
import type { EngineContext } from "./context";
import type { Model3dApi, ModelActivation, ModelFormat, ModelInfo, ModelLighting, ModelNodeState, ModelProjection, ModelRenderMode, ModelSection, ModelView, NewModel } from "./model3d-types";
import type { Rect, Rgb } from "./types";

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;

const RENDER_MODES: ModelRenderMode[] = [
  "Solid", "SolidWireframe", "Transparent", "TransparentWireframe", "BoundingBox", "TransparentBoundingBox", "TransparentBoundingBoxOutline", "Wireframe",
  "ShadedWireframe", "HiddenWireframe", "Vertices", "ShadedVertices", "Illustration", "SolidOutline", "ShadedIllustration",
];
const LIGHTINGS: ModelLighting[] = ["Artwork", "None", "White", "Day", "Night", "Hard", "Primary", "Blue", "Red", "Cube", "CAD", "Headlamp"];
const FITS = ["W", "H", "Min", "Max"] as const;

/** The largest model taken in: beyond this the document and its undo history would not fit in memory. */
const LARGEST_MODEL = 256 * 1024 * 1024;

/** What a dictionary or array holds at a place; nothing (rather than a failure) when it is not there to ask. */
const get = (o: Obj, key: string | number): Obj => (o.isNull() ? o : o.get(key));
const number = (o: Obj): number | undefined => (o.isNumber() ? o.asNumber() : undefined);
const name = (o: Obj): string | undefined => (o.isName() ? o.asName() : undefined);
const text = (o: Obj): string | undefined => (o.isString() ? o.asString() : undefined);
function numbers(o: Obj, count: number): number[] | undefined {
  if (!o.isArray() || o.length < count) return undefined;
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const n = number(get(o, i));
    if (n === undefined || !Number.isFinite(n)) return undefined;
    out.push(n);
  }
  return out;
}
const items = (o: Obj): Obj[] => (o.isArray() ? Array.from({ length: o.length }, (_, i) => get(o, i)) : []);
const same = (a: Obj, b: Obj) => a.isIndirect() && b.isIndirect() && a.asIndirect() === b.asIndirect();
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

// ---- Reading a view ------------------------------------------------------------

function readProjection(p: Obj): ModelProjection | undefined {
  if (!p.isDictionary()) return undefined;
  const fit = (key: string) => FITS.find((f) => f === name(get(p, key)));
  if (name(get(p, "Subtype")) === "O") {
    const binding = name(get(p, "OB"));
    return { kind: "orthographic", scale: number(get(p, "OS")) ?? 1, fit: binding === undefined || binding === "Absolute" ? "Absolute" : (fit("OB") ?? "Min") };
  }
  // A missing field of view is the whole half-space in the standard; no viewer shows that, and 90 is what they use.
  return { kind: "perspective", fov: number(get(p, "FOV")) ?? 90, fit: fit("PS") ?? "W" };
}

function readSection(s: Obj): ModelSection | null {
  if (!s.isDictionary()) return null;
  const o = get(s, "O");
  const angle = (i: number) => (o.isArray() && i < o.length ? (number(get(o, i)) ?? null) : i === 0 ? null : 0);
  const orientation: ModelSection["orientation"] = [angle(0), angle(1), angle(2)];
  // Exactly one of the three is null; anything else is read as the usual plane facing along x.
  if (orientation.filter((a) => a === null).length !== 1) orientation.splice(0, 3, null, orientation[1] ?? 0, orientation[2] ?? 0);
  const iv = get(s, "IV");
  return {
    center: (numbers(get(s, "C"), 3) as [number, number, number] | undefined) ?? [0, 0, 0],
    orientation,
    opacity: clamp01(number(get(s, "PO")) ?? 0.5),
    showIntersection: iv.isBoolean() ? iv.asBoolean() : false,
  };
}

function readNode(n: Obj): ModelNodeState | null {
  const called = n.isDictionary() ? text(get(n, "N")) : undefined;
  if (called === undefined) return null;
  const state: ModelNodeState = { name: called };
  const v = get(n, "V");
  if (v.isBoolean()) state.visible = v.asBoolean();
  const opacity = number(get(n, "O"));
  if (opacity !== undefined) state.opacity = clamp01(opacity);
  const matrix = numbers(get(n, "M"), 12);
  if (matrix) state.matrix = matrix;
  return state;
}

/** The kind a dictionary says it is; nothing for what is not a dictionary. */
const subtype = (o: Obj) => (o.isDictionary() ? name(get(o, "Subtype")) : undefined);

function readView(v: Obj, n: number): ModelView {
  const view: ModelView = { name: text(get(v, "XN")) || text(get(v, "IN")) || `View ${n + 1}` };
  const internal = text(get(v, "IN"));
  if (internal) view.internalName = internal;
  const source = name(get(v, "MS"));
  const c2w = numbers(get(v, "C2W"), 12);
  if (source === "M" && c2w) view.c2w = c2w;
  else if (source === "U3D") {
    const path = get(v, "U3DPath");
    const node = text(path) ?? (path.isArray() && path.length ? text(get(path, path.length - 1)) : undefined);
    if (node) view.cameraNode = node;
  }
  const orbit = number(get(v, "CO"));
  if (orbit !== undefined && orbit > 0) view.orbit = orbit;
  const projection = readProjection(get(v, "P"));
  if (projection) view.projection = projection;
  const bg = get(v, "BG");
  if (bg.isDictionary()) {
    const c = numbers(get(bg, "C"), 3);
    // Only RGB backgrounds are allowed there.
    view.background = c ? (c.map(clamp01) as Rgb) : [1, 1, 1];
  }
  const mode = RENDER_MODES.find((m) => m === subtype(get(v, "RM")));
  if (mode) view.renderMode = mode;
  const lighting = LIGHTINGS.find((l) => l === subtype(get(v, "LS")));
  if (lighting) view.lighting = lighting;
  const sections = items(get(v, "SA")).map(readSection).filter((s): s is ModelSection => !!s);
  if (sections.length) view.sections = sections;
  if (get(v, "NA").isArray()) view.nodes = items(get(v, "NA")).map(readNode).filter((s): s is ModelNodeState => !!s);
  return view;
}

// ---- Writing a view ------------------------------------------------------------

const reals = (d: Doc, values: number[]) => {
  const array = d.newArray();
  // Six significant figures after the point are more than a camera needs and keep the file's numbers short.
  for (const v of values) array.push(d.newReal(Math.round(v * 1e6) / 1e6));
  return array;
};

function checkView(view: ModelView): void {
  if (!view.name.trim()) throw new Error("The view must have a name.");
  if (view.c2w && !(view.c2w.length === 12 && view.c2w.every(Number.isFinite))) throw new Error("The camera data of the view is incorrect.");
  if (view.projection?.kind === "perspective" && !(view.projection.fov > 0 && view.projection.fov < 180)) throw new Error("The angle of the view must be more than 0 degrees and less than 180 degrees.");
  if (view.projection?.kind === "orthographic" && !(view.projection.scale > 0 && Number.isFinite(view.projection.scale))) throw new Error("The scale of the view must be more than 0.");
}

function writeView(d: Doc, view: ModelView): Obj {
  checkView(view);
  const v = d.newDictionary();
  v.put("Type", d.newName("3DView"));
  v.put("XN", d.newString(view.name.trim()));
  if (view.internalName) v.put("IN", d.newString(view.internalName));
  if (view.c2w) {
    v.put("MS", d.newName("M"));
    v.put("C2W", reals(d, view.c2w));
  } else if (view.cameraNode) {
    v.put("MS", d.newName("U3D"));
    v.put("U3DPath", d.newString(view.cameraNode));
  }
  if (view.orbit !== undefined && view.orbit > 0) v.put("CO", d.newReal(view.orbit));
  if (view.projection) {
    const p = d.newDictionary();
    if (view.projection.kind === "perspective") {
      p.put("Subtype", d.newName("P"));
      p.put("FOV", d.newReal(view.projection.fov));
      p.put("PS", d.newName(view.projection.fit));
    } else {
      p.put("Subtype", d.newName("O"));
      p.put("OS", d.newReal(view.projection.scale));
      p.put("OB", d.newName(view.projection.fit));
    }
    v.put("P", p);
  }
  if (view.background) {
    const bg = d.newDictionary();
    bg.put("Type", d.newName("3DBG"));
    bg.put("Subtype", d.newName("SC"));
    bg.put("C", reals(d, view.background.map(clamp01)));
    v.put("BG", bg);
  }
  if (view.renderMode) {
    const rm = d.newDictionary();
    rm.put("Type", d.newName("3DRenderMode"));
    rm.put("Subtype", d.newName(view.renderMode));
    v.put("RM", rm);
  }
  if (view.lighting) {
    const ls = d.newDictionary();
    ls.put("Type", d.newName("3DLightingScheme"));
    ls.put("Subtype", d.newName(view.lighting));
    v.put("LS", ls);
  }
  if (view.sections?.length) {
    const sa = d.newArray();
    for (const section of view.sections) {
      const s = d.newDictionary();
      s.put("Type", d.newName("3DCrossSection"));
      s.put("C", reals(d, section.center));
      const o = d.newArray();
      for (const angle of section.orientation) o.push(angle === null ? d.newNull() : d.newReal(angle));
      s.put("O", o);
      s.put("PO", d.newReal(clamp01(section.opacity)));
      s.put("IV", d.newBoolean(section.showIntersection));
      sa.push(s);
    }
    v.put("SA", sa);
  }
  if (view.nodes) {
    const na = d.newArray();
    for (const node of view.nodes) {
      const n = d.newDictionary();
      n.put("Type", d.newName("3DNode"));
      n.put("N", d.newString(node.name));
      if (node.visible !== undefined) n.put("V", d.newBoolean(node.visible));
      if (node.opacity !== undefined) n.put("O", d.newReal(clamp01(node.opacity)));
      if (node.matrix?.length === 12) n.put("M", reals(d, node.matrix));
      na.push(n);
    }
    v.put("NA", na);
  }
  return d.addObject(v);
}

// ---- Finding a model and its parts ------------------------------------------------

/** The first 3D instance of a RichMedia annotation's content; null when it has none (it is sound, video or Flash). */
function richInstance(annot: Obj): Obj | null {
  for (const configuration of items(get(get(annot, "RichMediaContent"), "Configurations"))) {
    for (const instance of items(get(configuration, "Instances"))) {
      if ((name(get(instance, "Subtype")) ?? name(get(configuration, "Subtype"))) === "3D" && get(instance, "Asset").isDictionary()) return instance;
    }
  }
  return null;
}

/** What kind of model annotation this is, if any. */
function modelKind(annot: Obj): "3D" | "RichMedia" | null {
  const subtype = name(get(annot, "Subtype"));
  if (subtype === "3D") return "3D";
  return subtype === "RichMedia" && richInstance(annot) ? "RichMedia" : null;
}

/** The stream holding the model's file, and how it says it is stored. */
function modelStream(annot: Obj, kind: "3D" | "RichMedia"): { stream: Obj | null; format: ModelFormat; fileName?: string } {
  if (kind === "3D") {
    let stream = get(annot, "3DD");
    // A reference dictionary stands between the annotation and a stream shared by several.
    if (stream.isDictionary() && !stream.isStream() && name(get(stream, "Type")) === "3DRef") stream = get(stream, "3DD");
    if (!stream.isStream()) return { stream: null, format: "other" };
    const subtype = name(get(stream, "Subtype"));
    return { stream, format: subtype === "U3D" || subtype === "PRC" ? subtype : "other" };
  }
  const asset = get(richInstance(annot)!, "Asset");
  const fileName = text(get(asset, "UF")) ?? text(get(asset, "F"));
  const ef = get(asset, "EF");
  const stream = get(ef, "F").isStream() ? get(ef, "F") : get(ef, "UF");
  const format: ModelFormat = /\.u3d$/i.test(fileName ?? "") ? "U3D" : /\.prc$/i.test(fileName ?? "") ? "PRC" : "other";
  return { stream: stream.isStream() ? stream : null, format, fileName };
}

/** The format a model's first bytes show, for a file whose name does not say. */
function formatOf(bytes: Uint8Array): ModelFormat {
  if (bytes.length >= 4 && bytes[0] === 0x55 && bytes[1] === 0x33 && bytes[2] === 0x44 && bytes[3] === 0) return "U3D";
  if (bytes.length >= 3 && bytes[0] === 0x50 && bytes[1] === 0x52 && bytes[2] === 0x43) return "PRC";
  return "other";
}

/**
 * A model's views in order, and which is shown first. A plain 3D
 * annotation may carry a view of its own outside the stream's list; it is
 * counted as the first.
 */
function viewList(annot: Obj, kind: "3D" | "RichMedia"): { views: Obj[]; first: number } {
  if (kind === "RichMedia") {
    const views = items(get(get(annot, "RichMediaContent"), "Views")).filter((v) => v.isDictionary());
    const chosen = get(get(get(annot, "RichMediaSettings"), "Activation"), "View");
    const at = chosen.isDictionary() ? views.findIndex((v) => same(v, chosen)) : -1;
    return { views, first: views.length ? Math.max(0, at) : -1 };
  }
  const { stream } = modelStream(annot, kind);
  const views = stream ? items(get(stream, "VA")).filter((v) => v.isDictionary()) : [];
  const pick = (v: Obj): number | undefined => {
    if (v.isDictionary()) {
      const at = views.findIndex((known) => same(known, v));
      if (at >= 0) return at;
      views.unshift(v);
      return 0;
    }
    if (v.isNumber()) return v.asNumber() >= 0 && v.asNumber() < views.length ? Math.floor(v.asNumber()) : undefined;
    if (v.isString()) {
      const at = views.findIndex((known) => text(get(known, "IN")) === v.asString());
      return at >= 0 ? at : undefined;
    }
    if (v.isName()) return v.asName() === "L" ? views.length - 1 : 0;
    return undefined;
  };
  const first = pick(get(annot, "3DV")) ?? (stream ? pick(get(stream, "DV")) : undefined) ?? 0;
  return { views, first: views.length ? Math.min(first, views.length - 1) : -1 };
}

function readActivation(annot: Obj, kind: "3D" | "RichMedia"): ModelActivation {
  if (kind === "RichMedia") {
    const settings = get(annot, "RichMediaSettings");
    const on = name(get(get(settings, "Activation"), "Condition"));
    const off = name(get(get(settings, "Deactivation"), "Condition"));
    const presentation = get(get(settings, "Activation"), "Presentation");
    const flag = (key: string, usual: boolean) => (get(presentation, key).isBoolean() ? get(presentation, key).asBoolean() : usual);
    return {
      activate: on === "PO" ? "page-open" : on === "PV" ? "page-visible" : "click",
      deactivate: off === "PC" ? "page-close" : off === "PI" ? "page-hidden" : "explicit",
      toolbar: flag("Toolbar", true),
      navigation: flag("NavigationPane", false),
    };
  }
  const a = get(annot, "3DA");
  const on = name(get(a, "A"));
  const off = name(get(a, "D"));
  const flag = (key: string, usual: boolean) => (get(a, key).isBoolean() ? get(a, key).asBoolean() : usual);
  return {
    activate: on === "PO" ? "page-open" : on === "PV" ? "page-visible" : "click",
    // A plain 3D annotation stops when its page goes out of view unless it says otherwise.
    deactivate: off === "XD" ? "explicit" : off === "PC" ? "page-close" : "page-hidden",
    toolbar: flag("TB", true),
    navigation: flag("NP", false),
  };
}

/** A stream's length as stored, without unpacking it. */
const storedLength = (stream: Obj | null) => (stream ? (number(get(stream, "Length")) ?? 0) : 0);

export function model3dApi(ctx: EngineContext): Model3dApi {
  /** Load a page and its annotations for `run`; nothing of them is kept afterwards. */
  function withPage<T>(index: number, run: (page: MuPDF.PDFPage, annots: MuPDF.PDFAnnotation[]) => T): T {
    const d = ctx.doc();
    if (!(Number.isInteger(index) && index >= 0 && index < d.countPages())) throw new Error("The document does not have this page.");
    const page = d.loadPage(index);
    const annots = page.getAnnotations();
    try {
      return run(page, annots);
    } finally {
      for (const annot of annots) annot.destroy();
      page.destroy();
    }
  }

  function findModel(annots: MuPDF.PDFAnnotation[], id: number): { annot: MuPDF.PDFAnnotation; object: Obj; kind: "3D" | "RichMedia" } {
    const annot = annots.find((a) => a.getObject().asIndirect() === id);
    const kind = annot && modelKind(annot.getObject());
    if (!annot || !kind) throw new Error("That 3D model no longer exists.");
    return { annot, object: annot.getObject(), kind };
  }

  function info(index: number, annot: MuPDF.PDFAnnotation, kind: "3D" | "RichMedia"): ModelInfo {
    const object = annot.getObject();
    const { stream, format, fileName } = modelStream(object, kind);
    const { views, first } = viewList(object, kind);
    const [x0, y0, x1, y1] = annot.getBounds();
    return {
      id: object.asIndirect(),
      page: index,
      bounds: [x0, y0, x1, y1],
      format,
      size: storedLength(stream),
      name: fileName || text(get(object, "Contents")) || text(get(object, "NM")) || "3D model",
      views: views.map(readView),
      defaultView: first,
      activation: readActivation(object, kind),
      hasPoster: get(get(object, "AP"), "N").isStream() || get(get(object, "AP"), "N").isDictionary(),
      richMedia: kind === "RichMedia",
    };
  }

  const pageModels = (index: number): ModelInfo[] =>
    withPage(index, (_page, annots) =>
      annots.flatMap((annot) => {
        const kind = modelKind(annot.getObject());
        return kind ? [info(index, annot, kind)] : [];
      }),
    );

  /**
   * Change a model's list of views. The list is first put in order — every
   * view an object of its own in the one list, a view that hung from the
   * annotation alone included — so that places in it mean what `pageModels`
   * said they mean; then `change` gives the new list and which is first.
   */
  function editViews(label: string, index: number, id: number, change: (d: Doc, views: Obj[], first: number) => { views: Obj[]; first: number }) {
    return ctx.edit(
      label,
      (d) =>
        withPage(index, (_page, annots) => {
          const { object, kind } = findModel(annots, id);
          const before = viewList(object, kind);
          const { views, first } = change(d, before.views.map((v) => (v.isIndirect() ? v : d.addObject(v))), before.first);
          const list = d.newArray();
          for (const v of views) list.push(v);
          const chosen = views.length ? views[Math.min(Math.max(first, 0), views.length - 1)] : null;
          if (kind === "RichMedia") {
            get(object, "RichMediaContent").put("Views", list);
            let settings = get(object, "RichMediaSettings");
            if (!settings.isDictionary()) object.put("RichMediaSettings", (settings = d.newDictionary()));
            let activation = get(settings, "Activation");
            if (!activation.isDictionary()) settings.put("Activation", (activation = d.newDictionary()));
            if (chosen) activation.put("View", chosen);
            else activation.delete("View");
            return;
          }
          const { stream } = modelStream(object, kind);
          if (!stream) throw new Error("This 3D model has no data that can keep views.");
          stream.put("VA", list);
          if (chosen) {
            stream.put("DV", d.newInteger(views.indexOf(chosen)));
            object.put("3DV", chosen);
          } else {
            stream.delete("DV");
            object.delete("3DV");
          }
        }),
      false,
    );
  }

  /** A model's file, unpacked. */
  function modelData(index: number, id: number): { format: ModelFormat; bytes: Uint8Array } {
    ctx.checkAllowed("copy");
    return withPage(index, (_page, annots) => {
      const { object, kind } = findModel(annots, id);
      const { stream, format } = modelStream(object, kind);
      if (!stream) throw new Error("The data of this 3D model is not in the file.");
      const bytes = ctx.toBytes(stream.readStream());
      return { format: format === "other" ? formatOf(bytes) : format, bytes };
    });
  }

  const checkIndex = (views: Obj[], index: number) => {
    if (!(Number.isInteger(index) && index >= 0 && index < views.length)) throw new Error("That view no longer exists.");
  };

  return {
    pageModels,

    documentModels() {
      const d = ctx.doc();
      const out: ModelInfo[] = [];
      for (let i = 0, n = d.countPages(); i < n; i++) {
        // Looked for in the page's own list first: loading every page of a long document to find none would be slow.
        if (items(d.findPage(i).get("Annots")).some((annot) => modelKind(annot))) out.push(...pageModels(i));
      }
      return out;
    },

    modelData,

    modelScene(index, id) {
      const { format, bytes } = modelData(index, id);
      return readModel(format, bytes);
    },

    readModelFile(format, bytes) {
      return readModel(format, bytes);
    },

    insertModel(index, model: NewModel) {
      const { bytes, format } = model;
      if (formatOf(bytes) !== format) throw new Error(format === "U3D" ? "This is not a U3D file." : "This is not a PRC file.");
      if (bytes.length > LARGEST_MODEL) throw new Error("This model is too large. The program cannot add it.");
      const [x0, y0, x1, y1] = model.bounds;
      if (!(x1 - x0 >= 1 && y1 - y0 >= 1)) throw new Error("The box for the model is too small.");
      let view = model.view;
      if (!view) {
        // The whole model, seen from where its size says it fits; a model that cannot be read still gets a view, of a guess.
        try {
          view = viewOfBox(sceneBox(readModel(format, bytes)));
        } catch {
          view = viewOfBox(null);
        }
      }
      const first = view;
      return ctx.edit(
        "Add 3D model",
        (d) =>
          withPage(index, (page) => {
            const made = writeView(d, first);
            const views = d.newArray();
            views.push(made);
            const data = d.newDictionary();
            data.put("Type", d.newName("3D"));
            data.put("Subtype", d.newName(format));
            data.put("VA", views);
            data.put("DV", d.newInteger(0));
            const stream = d.addStream(bytes, data);

            const annot = page.createAnnotation("3D");
            try {
              annot.setRect([x0, y0, x1, y1]);
              const object = annot.getObject();
              object.put("3DD", stream);
              object.put("3DV", made);
              // Started by a click and stopped by being told to, with the toolbar: what a reader expects of a model on a page.
              const activation = d.newDictionary();
              activation.put("A", d.newName("XA"));
              activation.put("D", d.newName("XD"));
              activation.put("DIS", d.newName("U"));
              activation.put("TB", d.newBoolean(true));
              activation.put("NP", d.newBoolean(false));
              object.put("3DA", activation);
              object.put("Contents", d.newString(model.name?.trim() || "3D model"));
              // Print flag: the poster is what a printed page shows.
              object.put("F", d.newInteger(4));

              const [width, height] = [x1 - x0, y1 - y0];
              const resources = d.newDictionary();
              let content = `0.88 g 0 0 ${width} ${height} re f 0.6 G 1 w 0.5 0.5 ${width - 1} ${height - 1} re S\n`;
              if (model.poster) {
                let image: MuPDF.Image;
                try {
                  image = new ctx.mupdf.Image(model.poster);
                } catch {
                  throw new Error("The program cannot read the image of the model.");
                }
                try {
                  const pictures = d.newDictionary();
                  pictures.put("Im0", d.addImage(image));
                  resources.put("XObject", pictures);
                  content = `q ${width} 0 0 ${height} 0 0 cm /Im0 Do Q\n`;
                } finally {
                  image.destroy();
                }
              }
              annot.setAppearance(null, null, [1, 0, 0, 1, 0, 0], [0, 0, width, height], resources, content);
            } finally {
              annot.destroy();
            }
          }),
        false,
      );
    },

    addModelView(index, id, view, makeDefault) {
      checkView(view);
      return editViews("Add 3D view", index, id, (d, views, first) => {
        views.push(writeView(d, view));
        return { views, first: makeDefault || first < 0 ? views.length - 1 : first };
      });
    },

    renameModelView(index, id, at, called) {
      if (!called.trim()) throw new Error("The view must have a name.");
      return editViews("Rename 3D view", index, id, (d, views, first) => {
        checkIndex(views, at);
        views[at].put("XN", d.newString(called.trim()));
        return { views, first };
      });
    },

    deleteModelView(index, id, at) {
      return editViews("Delete 3D view", index, id, (_d, views, first) => {
        checkIndex(views, at);
        views.splice(at, 1);
        // The view shown first stays the same one; when it is the one deleted, the list's first takes its place.
        return { views, first: at === first ? 0 : at < first ? first - 1 : first };
      });
    },

    setDefaultModelView(index, id, at) {
      return editViews("Set first 3D view", index, id, (_d, views) => {
        checkIndex(views, at);
        return { views, first: at };
      });
    },

    setModelBounds(index, id, bounds: Rect) {
      const [x0, y0, x1, y1] = bounds;
      if (!(x1 - x0 >= 1 && y1 - y0 >= 1)) throw new Error("The box for the model is too small.");
      return ctx.edit(
        "Move 3D model",
        () =>
          withPage(index, (_page, annots) => {
            // The poster is stretched to the new box as any annotation's appearance is.
            findModel(annots, id).annot.setRect([x0, y0, x1, y1]);
          }),
        false,
      );
    },
  };
}
