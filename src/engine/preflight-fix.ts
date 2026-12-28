/// Preflight's fix-ups: each one change to the open document, undone in one
/// step. What rewrites page content uses the same walk as the checks
/// (preflight-content.ts), so what was found is what gets changed.
///
/// Color is converted with MuPDF's own color management: its general CMYK and
/// gray profiles, not those of a particular press. An ICC-based RGB or CMYK
/// color is taken for the device color of the same kind.
import type * as MuPDF from "mupdf";
import type { EngineContext } from "./context";
import * as optimize from "./optimize";
import {
  initialColor, initialState, items, latin1, nameOf, numberOf, scales, spaceOf, useNames, walk,
  type Cache, type Frame, type Space, type Visitor,
} from "./preflight-content";
import { appearanceMatrix, appearances, boxOf, contentStreams, markups, pageMatrix, unitOf, visibleBox } from "./preflight";
import type { PreflightFix, PreflightFixResult } from "./preflight-types";
import * as sanitize from "./sanitize";
import * as standards from "./standards";

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;

interface Change {
  from: number;
  to: number;
  text: string;
  /** For two changes at one place: the larger wins (a form drawn at two sizes wants the wider line). */
  weight: number;
}

const bytesOf = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const number = (n: number) => String(Math.round(n * 10000) / 10000);

/**
 * Walk every page, with the looks of its comments and fields, letting
 * `visitor` ask for changes to the content it is shown, and write them.
 */
function rewrite(doc: Doc, visitor: (change: (frame: Frame, c: Change) => void) => Visitor, each?: (page: Obj) => void): number {
  useNames((name) => doc.newName(name));
  const cache: Cache = new Map();
  /** The changes to forms, patterns and appearances, which many pages may share: written at the end. */
  const shared = new Map<number, { stream: Obj; source: string; changes: Map<number, Change> }>();
  let changed = 0;

  const note = (changes: Map<number, Change>, c: Change) => {
    const held = changes.get(c.from);
    if (!held || c.weight > held.weight) changes.set(c.from, c);
  };
  const applied = (source: string, changes: Map<number, Change>) => {
    let out = "";
    let at = 0;
    for (const c of [...changes.values()].sort((a, b) => a.from - b.from || a.to - b.to)) {
      out += source.slice(at, c.from) + c.text;
      at = Math.max(at, c.to);
    }
    changed += changes.size;
    return out + source.slice(at);
  };

  const count = doc.countPages();
  for (let i = 0; i < count; i++) {
    const page = doc.findPage(i);
    const own = new Map<number, Change>();
    const seeing = visitor((frame, c) => {
      const num = frame.stream?.isIndirect() ? frame.stream.asIndirect() : 0;
      if (!frame.stream) return note(own, c);
      if (!shared.has(num)) shared.set(num, { stream: frame.stream, source: frame.source, changes: new Map() });
      note(shared.get(num)!.changes, c);
    });
    const resources = page.getInheritable("Resources");
    const start = initialState(pageMatrix(page));
    let source = "";
    try {
      source = contentStreams(page).map((s) => latin1(s.readStream().asUint8Array())).join("\n");
      walk({ source, resources, stream: null }, start, seeing, cache);
      for (const annot of markups(page)) {
        for (const { stream } of appearances(annot)) {
          const names = stream.get("Resources");
          const state = { ...start, ctm: appearanceMatrix(annot, stream, pageMatrix(page)) };
          walk({ source: latin1(stream.readStream().asUint8Array()), resources: names.isDictionary() ? names : resources, stream }, state, seeing, cache);
        }
      }
    } catch {
      // What cannot be read cannot be rewritten; the check says it is damaged.
      continue;
    }
    each?.(page);
    if (own.size) page.put("Contents", doc.addStream(bytesOf(applied(source, own)), doc.newDictionary()));
  }
  for (const { stream, source, changes } of shared.values()) stream.writeStream(bytesOf(applied(source, changes)));
  return changed;
}

// ---- Lines ---------------------------------------------------------------------

function thickenLines(doc: Doc, width: number): number {
  const lines = new Set<string>();
  rewrite(doc, (change) => ({
    paint({ kind, strokes, state, frame, op, pathStart }) {
      if (kind !== "path" || !strokes || pathStart === undefined) return;
      const scale = scales(state.ctm)[0];
      if (scale < 1e-6 || state.width * scale >= width - 0.0005) return;
      const wide = Math.ceil((width / scale) * 10000) / 10000;
      lines.add(`${frame.stream?.isIndirect() ? frame.stream.asIndirect() : frame.source.length}:${op.start}`);
      // A width may not be set while a path is being built: it goes before the path, and the old one back after.
      change(frame, { from: pathStart, to: pathStart, text: `${number(wide)} w\n`, weight: wide });
      change(frame, { from: op.end, to: op.end, text: `\n${number(state.width)} w`, weight: 0 });
    },
  }));
  return lines.size;
}

// ---- Color -----------------------------------------------------------------------

type Target = "gray" | "cmyk";

class Converter {
  private cache = new Map<string, number[]>();

  constructor(
    private mupdf: typeof MuPDF,
    readonly to: Target,
    readonly from: "rgb" | "all",
  ) {}

  get space(): MuPDF.ColorSpace {
    return this.to === "gray" ? this.mupdf.ColorSpace.DeviceGray : this.mupdf.ColorSpace.DeviceCMYK;
  }

  /** Whether colors of this space are to be changed. */
  wants(space: Space): boolean {
    const model = space.model === "indexed" ? space.base?.model : space.model;
    if (this.from === "rgb") return model === "rgb";
    if (model === "tint") return this.to === "gray";
    return model === "rgb" || model === "lab" || (model === "cmyk" && this.to === "gray");
  }

  /** A color in `space` as numbers in the target; null when it cannot be worked out. */
  convert(space: Space, color: number[]): number[] | null {
    if (space.model === "indexed") {
      const base = space.base!;
      const at = Math.round(color[0] ?? 0) * base.n;
      if (at + base.n > (space.table?.length ?? 0)) return null;
      const values = Array.from({ length: base.n }, (_, k) => space.table!.charCodeAt(at + k) / 255);
      // A Lab table's numbers run over Lab's own ranges.
      return this.convert(base, base.model === "lab" ? [values[0] * 100, values[1] * 255 - 128, values[2] * 255 - 128] : values);
    }
    if (space.model === "gray") return this.to === "gray" ? [color[0]] : [0, 0, 0, 1 - color[0]];
    if (space.model === "tint") {
      const mixed = evaluate(space.tint!, color);
      return mixed && space.base ? this.convert(space.base, mixed) : null;
    }
    if (space.model === "lab") return this.device(this.mupdf.ColorSpace.DeviceRGB, labToRgb(color));
    if (space.model === "rgb") {
      if (color.length !== 3) return null;
      // A neutral color stays a neutral: in print, black ink alone rather than all four.
      if (Math.max(...color) - Math.min(...color) < 0.002) return this.to === "gray" ? [color[0]] : [0, 0, 0, 1 - color[0]];
      return this.device(this.mupdf.ColorSpace.DeviceRGB, color);
    }
    if (space.model === "cmyk") {
      if (color.length !== 4) return null;
      if (this.to === "cmyk") return color;
      // Black ink alone is a gray already.
      if (color[0] + color[1] + color[2] < 0.002) return [1 - color[3]];
      return this.device(this.mupdf.ColorSpace.DeviceCMYK, color);
    }
    return null;
  }

  private device(from: MuPDF.ColorSpace, color: number[]): number[] {
    const key = `${from.getName()}:${color.join()}`;
    let out = this.cache.get(key);
    if (!out) {
      const pixel = new this.mupdf.Pixmap(from, [0, 0, 1, 1], false);
      const values = pixel.getPixels();
      color.forEach((c, k) => (values[k] = Math.round(Math.max(0, Math.min(1, c)) * 255)));
      const made = pixel.convertToColorSpace(this.space, false);
      out = [...made.getPixels().slice(0, made.getNumberOfComponents())].map((v) => v / 255);
      made.destroy();
      pixel.destroy();
      this.cache.set(key, out);
    }
    return out;
  }

  /** The operator that sets `values` in the target space. */
  operator(values: number[], stroke: boolean): string {
    const op = this.to === "gray" ? "g" : "k";
    return `${values.map(number).join(" ")} ${stroke ? op.toUpperCase() : op}`;
  }
}

function labToRgb([l = 0, a = 0, b = 0]: number[]): number[] {
  const y = (l + 16) / 116;
  const cube = (v: number) => (v > 6 / 29 ? v ** 3 : (v - 4 / 29) * 3 * (6 / 29) ** 2);
  const [X, Y, Z] = [0.9505 * cube(y + a / 500), cube(y), 1.089 * cube(y - b / 200)];
  const gamma = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
  return [3.2406 * X - 1.5372 * Y - 0.4986 * Z, -0.9689 * X + 1.8758 * Y + 0.0415 * Z, 0.0557 * X - 0.204 * Y + 1.057 * Z].map((v) => Math.max(0, Math.min(1, gamma(v))));
}

/** A tint function of the simple kinds (exponential, and those stitched of them) worked out; null for the sampled and programmed ones. */
function evaluate(fn: Obj, inputs: number[], depth = 0): number[] | null {
  if (!fn.isDictionary() || inputs.length !== 1 || depth > 4) return null;
  const list = (key: string, otherwise: number[]) => (fn.get(key).isArray() ? items(fn.get(key)).map((v) => numberOf(v)) : otherwise);
  const domain = list("Domain", [0, 1]);
  const x = Math.max(domain[0], Math.min(domain[1], inputs[0]));
  const type = numberOf(fn.get("FunctionType"), -1);
  if (type === 2) {
    const [c0, c1] = [list("C0", [0]), list("C1", [1])];
    return c0.map((v, k) => v + x ** numberOf(fn.get("N"), 1) * ((c1[k] ?? v) - v));
  }
  if (type === 3) {
    const bounds = list("Bounds", []);
    const encode = list("Encode", []);
    let i = bounds.findIndex((b) => x < b);
    if (i < 0) i = bounds.length;
    const [low, high] = [i ? bounds[i - 1] : domain[0], i < bounds.length ? bounds[i] : domain[1]];
    const at = high > low ? encode[2 * i] + ((x - low) / (high - low)) * (encode[2 * i + 1] - encode[2 * i]) : encode[2 * i];
    return evaluate(fn.get("Functions", i), [at], depth + 1);
  }
  return null;
}

/** Remake a picture's pixels in the target space, in the object it is in. */
function convertPicture(doc: Doc, mupdf: typeof MuPDF, ref: Obj, converter: Converter): boolean {
  // Parts keyed out by color, and colors mixed with a backdrop beforehand, do not survive a change of space.
  if (ref.get("Mask").isArray() || !ref.get("SMask", "Matte").isNull() || numberOf(ref.get("SMaskInData")) > 0) return false;
  const jpeg = items(ref.get("Filter")).map(nameOf).includes("DCTDecode");
  let image: MuPDF.Image | null = null;
  let pixmap: MuPDF.Pixmap | null = null;
  try {
    image = doc.loadImage(ref);
    const whole = image.toPixmap();
    pixmap = whole.convertToColorSpace(converter.space, false);
    whole.destroy();
    // CMYK is kept out of JPEG: programs disagree about which way round its values are.
    const fresh = jpeg && converter.to === "gray" ? new mupdf.Image(pixmap.asJPEG(90, false)) : new mupdf.Image(pixmap);
    const made = doc.addImage(fresh);
    fresh.destroy();
    const dict = doc.newDictionary();
    made.forEach((value: Obj, key: string | number) => dict.put(String(key), value));
    for (const key of ["SMask", "Mask", "Intent", "Interpolate", "StructParent", "OC", "Metadata"]) if (!ref.get(key).isNull()) dict.put(key, ref.get(key));
    const data = made.readRawStream();
    ref.writeObject(dict);
    ref.writeRawStream(data);
    // The picture made on the way is not part of the document.
    doc.deleteObject(made.asIndirect());
    return true;
  } catch {
    return false;
  } finally {
    pixmap?.destroy();
    image?.destroy();
  }
}

function convertColor(doc: Doc, mupdf: typeof MuPDF, to: Target, from: "rgb" | "all"): { changed: number; notes: string[] } {
  const converter = new Converter(mupdf, to, from);
  const pictures = new Map<number, { ref: Obj; space: Space }>();
  const left = { shading: new Set<string>(), inline: new Set<string>(), color: new Set<string>(), picture: 0 };
  const groups: Obj[] = [];
  const at = (frame: Frame, start: number) => `${frame.stream?.isIndirect() ? frame.stream.asIndirect() : frame.source.length}:${start}`;

  let changed = rewrite(
    doc,
    (change) => ({
      color(op, stroke, space, color, frame) {
        if (space.model === "pattern") {
          // An uncolored pattern's color is in a space the content names; changing it would mean naming another.
          if (space.base && converter.wants(space.base) && color.length) left.color.add(at(frame, op.start));
          return;
        }
        if (!converter.wants(space)) return;
        const values = converter.convert(space, color.length ? color : initialColor(space));
        if (!values) return void left.color.add(at(frame, op.start));
        change(frame, { from: op.start, to: op.end, text: converter.operator(values, stroke), weight: 1 });
      },
      paint({ kind, image, space, state, fills, strokes, frame, op }) {
        if (kind === "image" && image?.isIndirect() && space && converter.wants(space)) pictures.set(image.asIndirect(), { ref: image, space });
        else if (kind === "image" && image === null && space && converter.wants(space)) left.inline.add(at(frame, op.start));
        else if (kind === "shading" && space && converter.wants(space)) left.shading.add(at(frame, op.start));
        else if (kind === "path" || kind === "text") {
          const patterns = [fills && state.fill, strokes && state.stroke].filter((s): s is Space => !!s && s.model === "pattern" && !!s.base && !s.n);
          if (patterns.some((s) => converter.wants(s.base!))) left.shading.add(at(frame, op.start));
        }
      },
      enter(stream) {
        if (stream.get("Group").isDictionary()) groups.push(stream.get("Group"));
      },
    }),
    (page) => void (page.get("Group").isDictionary() && groups.push(page.get("Group"))),
  );

  for (const { ref } of pictures.values()) {
    if (convertPicture(doc, mupdf, ref, converter)) changed++;
    else left.picture++;
  }
  // Where see-through things are mixed, the space they are mixed in goes along.
  for (const group of groups) {
    const space = spaceOf(group.get("CS"), null);
    if (space.model !== "other" && converter.wants(space)) {
      group.put("CS", doc.newName(to === "gray" ? "DeviceGray" : "DeviceCMYK"));
      changed++;
    }
  }

  const notes: string[] = [];
  const left_ = (n: number, one: string, many: string) => void (n && notes.push(`The program did not convert ${n} ${n === 1 ? one : many}.`));
  left_(left.shading.size, "smooth shading", "smooth shadings");
  left_(left.inline.size, "image that is part of the page content", "images that are part of the page content");
  left_(left.picture, "image of a type that it cannot create again", "images of a type that it cannot create again");
  left_(left.color.size, "color setting of a pattern, or of a spot ink with a mix that it cannot calculate", "color settings of patterns, or of spot inks with a mix that it cannot calculate");
  if (to === "cmyk") notes.push("The program used its general CMYK profile. For a specific press and paper, ask the print shop for their profile.");
  return { changed, notes };
}

// ---- Boxes -------------------------------------------------------------------------

function setBoxes(doc: Doc, bleed: number): { changed: number; notes: string[] } {
  let changed = 0;
  let tight = 0;
  const count = doc.countPages();
  const array = (values: number[]) => {
    const out = doc.newArray();
    for (const v of values) out.push(Math.round(v * 1000) / 1000);
    return out;
  };
  for (let i = 0; i < count; i++) {
    const page = doc.findPage(i);
    const media = boxOf(page, "MediaBox", true) ?? [0, 0, 612, 792];
    const outer = visibleBox(page);
    const b = bleed / unitOf(page);
    let trim = boxOf(page, "TrimBox");
    const made = !trim;
    if (!trim) {
      // The bleed is taken to be inside the page's edges, unless the page is too small to have it.
      const inset = outer[2] - outer[0] > b * 2 + 1 && outer[3] - outer[1] > b * 2 + 1 ? b : 0;
      trim = [outer[0] + inset, outer[1] + inset, outer[2] - inset, outer[3] - inset];
      page.put("TrimBox", array(trim));
    }
    const held = boxOf(page, "BleedBox");
    const room = held ?? outer;
    const enough = Math.min(trim[0] - room[0], trim[1] - room[1], room[2] - trim[2], room[3] - trim[3]) >= b - 0.01;
    if (held && enough) {
      if (made) changed++;
      continue;
    }
    const wanted = [trim[0] - b, trim[1] - b, trim[2] + b, trim[3] + b];
    const fits = [Math.max(wanted[0], media[0]), Math.max(wanted[1], media[1]), Math.min(wanted[2], media[2]), Math.min(wanted[3], media[3])];
    if (fits.some((v, k) => Math.abs(v - wanted[k]) > 0.01)) tight++;
    page.put("BleedBox", array(fits));
    // Nothing outside the crop box is shown or printed, so it may not cut into the bleed.
    const crop = boxOf(page, "CropBox", true);
    if (crop && (fits[0] < crop[0] || fits[1] < crop[1] || fits[2] > crop[2] || fits[3] > crop[3]))
      page.put("CropBox", array([Math.min(crop[0], fits[0]), Math.min(crop[1], fits[1]), Math.max(crop[2], fits[2]), Math.max(crop[3], fits[3])]));
    changed++;
  }
  const notes = tight ? [`${tight} ${tight === 1 ? "page does" : "pages do"} not have sufficient space outside the trim box for this bleed. Create the document again with the bleed.`] : [];
  return { changed, notes };
}

// ---- The rest ----------------------------------------------------------------------

function embedFonts(doc: Doc): { changed: number; notes: string[] } {
  let changed = 0;
  const notes: string[] = [];
  for (const problem of standards.look(doc, "PDF/A-2b")) {
    if (problem.rule !== "font-not-embedded") continue;
    if (problem.fix) {
      problem.fix(doc);
      changed += problem.count;
    } else notes.push(`${problem.message}.`);
  }
  return { changed, notes };
}

export function applyFix(ctx: EngineContext, fix: PreflightFix): PreflightFixResult {
  let changed = 0;
  let notes: string[] = [];
  const done = (name: string, run: (d: Doc) => { changed: number; notes?: string[] }, changesPages = false, leavesTraces = false): PreflightFixResult => {
    const info = ctx.edit(
      `Preflight: ${name}`,
      (d) => {
        const out = run(d);
        changed = out.changed;
        notes = out.notes ?? [];
      },
      changesPages,
      leavesTraces,
    );
    return { info, changed, notes };
  };
  const removal = (name: string, kind: "scripts" | "attachments" | "hiddenLayers") =>
    done(
      name,
      (d) => {
        const out = sanitize.removeWithNotes(d, [kind]);
        return { changed: out.removed[kind] ?? 0, notes: out.notes };
      },
      false,
      true,
    );

  switch (fix.kind) {
    case "embed-fonts":
      return done("embed fonts", embedFonts);
    case "thicken-lines":
      if (!(fix.width > 0 && fix.width <= 5)) throw new Error("The line width must be between 0 and 5 points");
      return done("increase line width", (d) => ({ changed: thickenLines(d, fix.width) }));
    case "convert-color":
      return done(fix.to === "gray" ? "convert to gray" : "convert to CMYK", (d) => convertColor(d, ctx.mupdf, fix.to, fix.from), false, true);
    case "flatten-annotations":
      return done(
        "flatten comments and form fields",
        (d) => {
          let count = 0;
          for (let i = 0; i < d.countPages(); i++) count += markups(d.findPage(i)).length;
          if (count) d.bake(true, true);
          return { changed: count };
        },
        false,
        true,
      );
    case "flatten-layers":
      return removal("flatten layers", "hiddenLayers");
    case "remove-scripts":
      return removal("remove scripts", "scripts");
    case "remove-attachments":
      return removal("remove attached files", "attachments");
    case "set-boxes":
      if (!(fix.bleed >= 0 && fix.bleed <= 72)) throw new Error("The bleed must be between 0 and 72 points");
      return done("set trim and bleed boxes", (d) => setBoxes(d, fix.bleed));
    case "downsample":
      if (!(fix.to >= 36 && fix.to <= 1200 && fix.above >= fix.to)) throw new Error("The new resolution must be between 36 and 1200 ppi. The limit must not be less than the new resolution.");
      return done(
        "decrease image resolution",
        (d) => {
          let count = 0;
          for (const { ref, dpi } of optimize.placedPictures(d).values()) if (optimize.shrink(d, ref, dpi, { downsample: { above: fix.above, to: fix.to } })) count++;
          return { changed: count };
        },
        false,
        true,
      );
  }
}
