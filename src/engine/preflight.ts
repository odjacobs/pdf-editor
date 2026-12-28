/// Preflight: looking through a document for what a profile of
/// print-production rules asks about, page by page, saying where each thing is.
/// The fix-ups are in preflight-fix.ts and the report in preflight-report.ts.
///
/// Page content, the forms and patterns it draws, and the looks of comments
/// and form fields are read with the walk of preflight-content.ts. Not looked
/// into: the drawing inside Type 3 letters, and soft masks.
import type * as MuPDF from "mupdf";
import type { EngineContext } from "./context";
import {
  boundsOf, initialState, isWhite, items, matrixOf, nameOf, numberOf, scales, times, useNames, walk, latin1,
  type Cache, type Font, type Matrix, type Paint, type Space, type Visitor,
} from "./preflight-content";
import { applyFix } from "./preflight-fix";
import { CHECKS, MAX_PLACES, checkInfo, sortGroups } from "./preflight-profiles";
import { reportPdf } from "./preflight-report";
import type { BoxEntry, CheckId, FontEntry, ObjectKind, PictureEntry, PreflightApi, PreflightGroup, PreflightPlace, PreflightProfile, PreflightResult, Severity } from "./preflight-types";
import * as standards from "./standards";
import type { Rect } from "./types";

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;

const PLACES_PER_PAGE = 20;

/** Findings gathered into groups. */
class Findings {
  private groups = new Map<string, PreflightGroup & { seen: Set<number>; here: Map<number, number> }>();
  private once = new Set<string>();

  constructor(private profile: PreflightProfile) {}

  wants(check: CheckId): boolean {
    return !!this.profile.checks[check];
  }

  limit(check: CheckId): number {
    return this.profile.checks[check]?.limit ?? checkInfo(check).limit?.initial ?? 0;
  }

  add(check: CheckId, page: number, detail: string, rest: { box?: Rect; object?: ObjectKind; name?: string; once?: string } = {}) {
    const setting = this.profile.checks[check];
    if (!setting) return;
    if (rest.once !== undefined) {
      const key = `${check}:${rest.once}`;
      if (this.once.has(key)) return;
      this.once.add(key);
    }
    const words = { text: "text", picture: "images", drawing: "drawings" };
    const title = check === "color-spot" && rest.name ? `Spot color ${rest.name}` : checkInfo(check).title;
    const key = [check, rest.object, rest.name].filter(Boolean).join(":");
    this.put(key, { check, object: rest.object, severity: setting.severity, title: rest.object ? `${title}: ${words[rest.object]}` : title }, { page, detail, ...(rest.box ? { box: rest.box } : {}) });
  }

  put(key: string, head: Pick<PreflightGroup, "check" | "object" | "severity" | "title" | "rule">, place: PreflightPlace, times = 1) {
    let group = this.groups.get(key);
    if (!group) {
      group = { key, ...head, count: 0, pages: [], places: [], seen: new Set(), here: new Map() };
      this.groups.set(key, group);
    }
    group.count += times;
    if (place.page >= 0 && !group.seen.has(place.page)) {
      group.seen.add(place.page);
      group.pages.push(place.page);
    }
    const here = group.here.get(place.page) ?? 0;
    if (here < PLACES_PER_PAGE && group.places.length < MAX_PLACES) {
      group.places.push(place);
      group.here.set(place.page, here + 1);
    }
  }

  result(): PreflightGroup[] {
    const order = CHECKS.map((c) => c.id as string);
    const list = [...this.groups.values()].map(({ seen: _seen, here: _here, ...group }) => ({ ...group, pages: group.pages.sort((a, b) => a - b) }));
    return sortGroups(list.sort((a, b) => order.indexOf(a.check) - order.indexOf(b.check)));
  }
}

// ---- Pages -------------------------------------------------------------------

export const boxOf = (page: Obj, name: string, inherited = false): number[] | null => {
  const value = inherited ? page.getInheritable(name) : page.get(name);
  if (!value.isArray() || value.length < 4) return null;
  const n = [0, 1, 2, 3].map((k) => numberOf(value.get(k)));
  return [Math.min(n[0], n[2]), Math.min(n[1], n[3]), Math.max(n[0], n[2]), Math.max(n[1], n[3])];
};

/** The part of a page that is shown, in its own coordinates. */
export function visibleBox(page: Obj): number[] {
  const media = boxOf(page, "MediaBox", true) ?? [0, 0, 612, 792];
  const crop = boxOf(page, "CropBox", true);
  if (!crop) return media;
  const cut = [Math.max(media[0], crop[0]), Math.max(media[1], crop[1]), Math.min(media[2], crop[2]), Math.min(media[3], crop[3])];
  return cut[2] - cut[0] >= 1 && cut[3] - cut[1] >= 1 ? cut : media;
}

export const rotationOf = (page: Obj) => ((Math.round(numberOf(page.getInheritable("Rotate")) / 90) % 4) + 4) % 4;
export const unitOf = (page: Obj) => numberOf(page.get("UserUnit"), 1) || 1;

/** Takes the page's own coordinates to page space: from the top-left of the page as shown, y down, in points. */
export function pageMatrix(page: Obj): Matrix {
  const [x0, y0, x1, y1] = visibleBox(page);
  const u = unitOf(page);
  return (
    [
      [u, 0, 0, -u, -x0 * u, y1 * u],
      [0, u, u, 0, -y0 * u, -x0 * u],
      [-u, 0, 0, u, x1 * u, -y0 * u],
      [0, -u, -u, 0, y1 * u, x1 * u],
    ] as Matrix[]
  )[rotationOf(page)];
}

export const contentStreams = (page: Obj) => items(page.get("Contents")).filter((s) => s.isStream());

/** The comments and fields of a page: everything on its list but links and the windows of comments. */
export const markups = (page: Obj) => items(page.get("Annots")).filter((a) => a.isDictionary() && !["Link", "Popup"].includes(nameOf(a.get("Subtype"))));

/** The looks of a comment or field: every stream of its normal appearance, the one showing first. */
export function appearances(annot: Obj): { stream: Obj; shown: boolean }[] {
  const normal = annot.get("AP", "N");
  if (normal.isStream()) return [{ stream: normal, shown: true }];
  const out: { stream: Obj; shown: boolean }[] = [];
  const state = nameOf(annot.get("AS"));
  if (normal.isDictionary()) normal.forEach((value: Obj, key: string | number) => void (value.isStream() && out.push({ stream: value, shown: String(key) === state })));
  return out.sort((a, b) => Number(b.shown) - Number(a.shown));
}

/** Where an appearance stream's coordinates land: its box, turned by its matrix, fitted into the annotation's place. */
export function appearanceMatrix(annot: Obj, stream: Obj, page: Matrix): Matrix {
  const matrix = matrixOf(stream.get("Matrix"));
  const box = boxOf(stream, "BBox") ?? [0, 0, 1, 1];
  const turned = boundsOf(matrix, [box[0], box[1], box[2], box[1], box[2], box[3], box[0], box[3]]);
  const rect = boxOf(annot, "Rect") ?? turned;
  const sx = turned[2] - turned[0] > 1e-6 ? (rect[2] - rect[0]) / (turned[2] - turned[0]) : 1;
  const sy = turned[3] - turned[1] > 1e-6 ? (rect[3] - rect[1]) / (turned[3] - turned[1]) : 1;
  return times(matrix, times([sx, 0, 0, sy, rect[0] - turned[0] * sx, rect[1] - turned[1] * sy], page));
}

// ---- Pictures ------------------------------------------------------------------

const filtersOf = (image: Obj) => items(image.get("Filter")).map(nameOf);

/** The luminance table the JPEG standard gives, which "quality" scales. */
const JPEG_TABLE = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];

/**
 * The quality a JPEG was saved at, as far as its quantization table tells:
 * programs that build their tables their own way come out near, not exact.
 */
export function jpegQuality(data: Uint8Array): number | null {
  for (let i = 2; i + 4 < data.length && data[i] === 0xff; ) {
    const marker = data[i + 1];
    const length = data[i + 2] * 256 + data[i + 3];
    if (marker === 0xda) break;
    if (marker === 0xdb) {
      for (let at = i + 4; at < i + 2 + length; ) {
        const wide = data[at] >> 4;
        const id = data[at] & 15;
        const size = wide ? 128 : 64;
        if (id === 0) {
          let sum = 0;
          for (let k = 0; k < 64; k++) sum += wide ? data[at + 1 + 2 * k] * 256 + data[at + 2 + 2 * k] : data[at + 1 + k];
          const scale = (sum / JPEG_TABLE.reduce((a, b) => a + b, 0)) * 100;
          return Math.max(1, Math.min(100, Math.round(scale <= 100 ? (200 - scale) / 2 : 5000 / scale)));
        }
        at += 1 + size;
      }
    }
    i += 2 + length;
  }
  return null;
}

// ---- Actions ---------------------------------------------------------------------

/** The kinds of action that run something or reach outside the document: those sanitize.ts takes out. */
const UNWANTED = new Set(["JavaScript", "Launch", "SubmitForm", "ImportData", "GoToR", "GoToE"]);

/** The unwanted actions in a chain, by their kinds. */
function actionsIn(action: Obj, depth = 0, out: string[] = []): string[] {
  if (depth > 20 || !action.isDictionary() || action.isStream()) return out;
  const kind = nameOf(action.get("S"));
  if (UNWANTED.has(kind) || (kind && !action.get("JS").isNull())) out.push(kind);
  for (const next of items(action.get("Next"))) actionsIn(next, depth + 1, out);
  return out;
}

/** The unwanted actions an object holds: its own (/A) and those tied to events (/AA). */
function actionsOf(holder: Obj, open = "A"): string[] {
  const out = actionsIn(holder.get(open));
  const events = holder.get("AA");
  if (events.isDictionary()) events.forEach((action: Obj) => void actionsIn(action, 0, out));
  return out;
}

const actionWords = (kinds: string[]) => [...new Set(kinds)].map((k) => (k === "JavaScript" ? "a script" : `a ${k} action`)).join(", ");

// ---- The analysis ----------------------------------------------------------------

interface Gathered {
  fonts: Map<string, FontEntry>;
  pictures: Map<string, PictureEntry>;
  colorSpaces: Set<string>;
  spots: Set<string>;
  boxes: Map<string, BoxEntry>;
}

const WORD_FOR: Partial<Record<Space["model"], CheckId>> = { gray: "color-gray", rgb: "color-rgb", cmyk: "color-cmyk", lab: "color-lab" };

/** Note the colors something is painted with. */
function colors(f: Findings, held: Gathered, space: Space, object: ObjectKind, page: number, box: Rect | undefined, detail: string) {
  let under = space;
  if (under.model === "indexed" || under.model === "pattern") {
    if (!under.base) return;
    under = under.base;
  }
  held.colorSpaces.add(under.label);
  if (under.managed) f.add("color-icc", page, `${detail} in ${under.label}`, { box, object });
  if (under.model === "tint") {
    for (const name of under.spots) {
      held.spots.add(name);
      f.add("color-spot", page, `${detail} in ${name}`, { box, object, name });
    }
    if (under.spots.length || !under.base) return;
    under = under.base;
  }
  const check = WORD_FOR[under.model];
  if (check) f.add(check, page, `${detail} in ${space.label}`, { box, object });
}

const round = (n: number) => Math.round(n * 100) / 100;
const rounded = (box: Rect): Rect => box.map(round) as Rect;

function pageFindings(doc: Doc, index: number, f: Findings, held: Gathered, cache: Cache, qualities: Map<number, number | null>) {
  const page = doc.findPage(index);
  const toPage = pageMatrix(page);
  const [vx0, vy0, vx1, vy1] = visibleBox(page);
  const whole: Rect = rounded(boundsOf(toPage, [vx0, vy0, vx1, vy1]));
  let painted = false;
  let suffix = "";

  const font = (font: Font, box: Rect) => {
    let entry = held.fonts.get(font.id);
    if (!entry) {
      entry = { id: font.id, name: font.name, type: font.type, embedded: font.embedded, subset: font.subset, pages: [] };
      held.fonts.set(font.id, entry);
    }
    if (entry.pages[entry.pages.length - 1] !== index) entry.pages.push(index);
    const once = `${index}:${font.id}`;
    const detail = `${font.name} (${font.type})${suffix}`;
    if (!font.embedded) f.add("font-not-embedded", index, detail, { box, once });
    else if (!font.subset && !font.type3) f.add("font-not-subset", index, detail, { box, once });
    if (font.type3) f.add("font-type3", index, detail, { box, once });
  };

  const image = (paint: Paint, box: Rect) => {
    const object = paint.image;
    const inline = paint.inline;
    const entry = (long: string, short: string) => inline?.get(long) ?? inline?.get(short);
    const [w, h] = object ? [numberOf(object.get("Width")), numberOf(object.get("Height"))] : [entry("Width", "W") as number, entry("Height", "H") as number];
    const mask = object ? object.get("ImageMask").isBoolean() && object.get("ImageMask").asBoolean() : entry("ImageMask", "IM") === true;
    const bits = mask ? 1 : object ? numberOf(object.get("BitsPerComponent"), 8) : ((entry("BitsPerComponent", "BPC") as number) ?? 8);
    const m = paint.state.ctm;
    const [across, up] = [Math.hypot(m[0], m[1]), Math.hypot(m[2], m[3])];
    if (!w || !h || across < 0.01 || up < 0.01) return;
    const ppi = Math.min(w / across, h / up) * 72;
    const detail = `${w} x ${h} image at ${Math.round(ppi)} ppi${suffix}`;
    const num = object?.isIndirect() ? object.asIndirect() : 0;
    const filters = object ? filtersOf(object) : [];
    const id = num ? String(num) : `inline:${index}:${paint.op.start}`;
    const known = held.pictures.get(id);
    if (known) known.ppi = Math.min(known.ppi, Math.round(ppi));
    else
      held.pictures.set(id, {
        id, page: index, width: w, height: h, ppi: Math.round(ppi), bits,
        color: mask ? "stencil" : (paint.space?.label ?? "from the image data"),
        filter: filters.join(", "), bytes: object ? numberOf(object.get("Length")) : 0,
      });
    if (bits === 1) {
      if (ppi < f.limit("image-low-res-bw") - 0.5) f.add("image-low-res-bw", index, detail, { box });
    } else {
      if (ppi < f.limit("image-low-res") - 0.5) f.add("image-low-res", index, detail, { box });
      if (ppi > f.limit("image-high-res") + 0.5) f.add("image-high-res", index, detail, { box });
    }
    if (f.wants("image-low-quality") && object && num && filters.length === 1 && filters[0] === "DCTDecode") {
      if (!qualities.has(num)) qualities.set(num, jpegQuality(object.readRawStream().asUint8Array()));
      const quality = qualities.get(num);
      if (quality != null && quality < f.limit("image-low-quality")) f.add("image-low-quality", index, `${w} x ${h} JPEG at approximately quality ${quality}${suffix}`, { box });
    }
  };

  const visitor: Visitor = {
    paint(paint) {
      painted = true;
      const { state, kind } = paint;
      // A shading with no box of its own covers whatever is clipped to: the whole page will do.
      const box = kind === "shading" && paint.box.every((v) => v === 0) ? whole : rounded(paint.box);
      const object: ObjectKind = kind === "text" ? "text" : kind === "image" ? "picture" : "drawing";
      const what = kind === "text" ? "Text" : kind === "image" ? "Image" : kind === "shading" ? "Shading" : "Drawing";

      if (kind === "text" && state.font) {
        font(state.font, box);
        const size = Math.abs(state.size) * Math.hypot(state.ctm[2], state.ctm[3]);
        if ((paint.fills || paint.strokes) && size < f.limit("text-small") - 0.005) f.add("text-small", index, `${state.font.name}, ${round(size)} pt${suffix}`, { box });
      }
      if (kind === "image") image(paint, box);

      const used: { space: Space; color: number[]; over: boolean }[] = [];
      if (kind === "image" && paint.space) used.push({ space: paint.space, color: [], over: state.overprintFill });
      else if (kind === "shading" && paint.space) used.push({ space: paint.space, color: [], over: state.overprintFill });
      else {
        if (paint.fills) used.push({ space: state.fill, color: state.fillColor, over: state.overprintFill });
        if (paint.strokes) used.push({ space: state.stroke, color: state.strokeColor, over: state.overprintStroke });
      }
      for (const { space, color, over } of used) {
        colors(f, held, space, object, index, box, what + suffix);
        if (!over) continue;
        f.add("overprint", index, `${what} set to overprint${suffix}`, { box, object });
        if (isWhite(space, color)) f.add("white-overprint", index, `White ${what.toLowerCase()} set to overprint${suffix}`, { box, object });
      }

      const seeThrough = state.blend || (paint.fills && state.alphaFill) || (paint.strokes && state.alphaStroke) || (kind === "image" && (state.alphaFill || !!paint.image?.get("SMask").isStream() || numberOf(paint.image?.get("SMaskInData") ?? page.get("SMaskInData")) > 0));
      if (seeThrough) f.add("transparency", index, `Transparent ${what.toLowerCase()}${suffix}`, { box, object });

      if (kind === "path" && paint.strokes) {
        const width = state.width * scales(state.ctm)[0];
        if (width < f.limit("hairline") - 0.0005) f.add("hairline", index, `Line ${width ? `${Math.round(width * 1000) / 1000} pt wide` : "with the minimum width of the device"}${suffix}`, { box });
      }
    },
    damaged(what) {
      f.add("damaged", index, what + suffix, { box: whole, once: `${index}:${what}` });
    },
  };

  let source = "";
  try {
    source = contentStreams(page)
      .map((s) => {
        const text = latin1(s.readStream().asUint8Array());
        // MuPDF gives nothing, without complaint, for packed data it cannot unpack. Eight bytes are what packing nothing takes.
        if (!text && !s.get("Filter").isNull() && numberOf(s.get("Length")) > 8) f.add("damaged", index, "The program cannot decode the page content", { box: whole });
        return text;
      })
      .join("\n");
  } catch {
    painted = true;
    f.add("damaged", index, "The program cannot decode the page content", { box: whole });
  }
  const resources = page.getInheritable("Resources");
  try {
    walk({ source, resources, stream: null }, initialState(toPage), visitor, cache);
  } catch {
    f.add("damaged", index, "The program cannot read the page content", { box: whole });
  }

  // Comments and fields, and what is on them.
  for (const annot of items(page.get("Annots"))) {
    if (!annot.isDictionary()) continue;
    const subtype = nameOf(annot.get("Subtype"));
    const rect = boxOf(annot, "Rect");
    const box = rect ? rounded(boundsOf(toPage, [rect[0], rect[1], rect[2], rect[3]])) : undefined;
    const actions = actionsOf(annot);
    if (actions.length) f.add("scripts", index, `${subtype === "Widget" ? "Form field" : subtype === "Link" ? "Link" : "Comment"} with ${actionWords(actions)}`, { box });
    if (subtype === "Link" || subtype === "Popup") continue;
    painted = true;
    const flags = numberOf(annot.get("F"));
    const kind = subtype === "Widget" ? "Form field" : `${subtype} comment`;
    if (["Screen", "Movie", "Sound", "RichMedia", "3D"].includes(subtype)) f.add("media", index, `${subtype} object`, { box });
    else {
      f.add("annotations", index, kind, { box });
      if (flags & 4 && !(flags & 2)) f.add("annotations-printing", index, kind, { box });
    }
    if (subtype === "FileAttachment") f.add("attachments", index, "File attached to a comment", { box });
    if (flags & (2 | 32)) continue;
    const showing = appearances(annot)[0];
    if (!showing?.shown) continue;
    suffix = " (in a comment or field)";
    const own = showing.stream.get("Resources");
    try {
      walk({ source: latin1(showing.stream.readStream().asUint8Array()), resources: own.isDictionary() ? own : resources, stream: showing.stream }, initialState(appearanceMatrix(annot, showing.stream, toPage)), visitor, cache);
    } catch {
      f.add("damaged", index, "The program cannot read the appearance of a comment or field", { box });
    }
    suffix = "";
  }

  const pageActions = actionsOf(page);
  if (pageActions.length) f.add("scripts", index, `The page runs ${actionWords(pageActions)}`, { box: whole });
  if (!painted) f.add("empty-page", index, "The page is empty", { box: whole });

  // The page's boxes.
  const [trim, bleed] = [boxOf(page, "TrimBox"), boxOf(page, "BleedBox")];
  const entry = { media: boxOf(page, "MediaBox", true) ?? [0, 0, 612, 792], crop: boxOf(page, "CropBox", true), trim, bleed, rotate: rotationOf(page) * 90, pages: [] as number[] };
  const key = JSON.stringify([entry.media, entry.crop, trim, bleed, entry.rotate]);
  if (!held.boxes.has(key)) held.boxes.set(key, entry);
  held.boxes.get(key)!.pages.push(index);
  if (!trim || !bleed) f.add("boxes-missing", index, !trim && !bleed ? "No trim box or bleed box" : !trim ? "No trim box" : "No bleed box", { box: whole });
  if (trim) {
    const outer = bleed ?? visibleBox(page);
    const least = Math.min(trim[0] - outer[0], trim[1] - outer[1], outer[2] - trim[2], outer[3] - trim[3]) * unitOf(page);
    if (least < f.limit("bleed-small") - 0.05) f.add("bleed-small", index, `Bleed of ${round(Math.max(0, least))} pt`, { box: whole });
  }
}

/** What belongs to the document as a whole, or to pages compared with one another. */
function documentFindings(ctx: EngineContext, doc: Doc, profile: PreflightProfile, f: Findings) {
  const trailer = doc.getTrailer();
  const root = trailer.get("Root");

  if (trailer.get("Encrypt").isDictionary() || ctx.security().encrypted) f.add("encryption", -1, "The file has a password or protection");

  const version = doc.getVersion() / 10;
  const named = nameOf(root.get("Version"));
  const actual = Math.max(version, Number(named) || 0);
  if (actual > f.limit("pdf-version") + 0.001) f.add("pdf-version", -1, `The file is PDF ${actual.toFixed(1)}`);

  const scripts: string[] = [];
  const names = root.get("Names", "JavaScript");
  if (!names.isNull()) scripts.push("Scripts that run when the document opens");
  for (const [holder, where] of [[root, "The document"]] as const) {
    const events = actionsOf(holder, "OpenAction");
    if (events.length) scripts.push(`${where} runs ${actionWords(events)}`);
  }
  for (const detail of scripts) f.add("scripts", -1, detail);

  if (!root.get("Names", "EmbeddedFiles").isNull()) f.add("attachments", -1, "The document has attached files");

  const layers = items(root.get("OCProperties", "OCGs"));
  for (const layer of layers) f.add("layers", -1, layer.get("Name").isString() ? `Layer "${layer.get("Name").asString()}"` : "Layer with no name");

  if (f.wants("page-size") || f.wants("page-rotation")) {
    const count = doc.countPages();
    const sizes: string[] = [];
    const turns: number[] = [];
    for (let i = 0; i < count; i++) {
      const page = doc.findPage(i);
      const box = boxOf(page, "TrimBox") ?? visibleBox(page);
      sizes.push(`${Math.round((box[2] - box[0]) * unitOf(page))} x ${Math.round((box[3] - box[1]) * unitOf(page))} pt`);
      turns.push(rotationOf(page) * 90);
    }
    /** The commonest value: the pages that differ from it are the ones to look at. */
    const usual = <T>(list: T[]) => {
      const counts = new Map<T, number>();
      for (const v of list) counts.set(v, (counts.get(v) ?? 0) + 1);
      return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
    };
    const size = usual(sizes);
    const turn = usual(turns);
    for (let i = 0; i < count; i++) {
      if (sizes[i] !== size) f.add("page-size", i, `${sizes[i]}. Most pages are ${size}.`);
      if (turns[i] !== turn) f.add("page-rotation", i, `Rotated ${turns[i]} degrees. Most pages are rotated ${turn} degrees.`);
    }
  }

  if (profile.standard) {
    // Looked at on a copy: the standards check may number objects anew.
    const copy = ctx.copy();
    try {
      const report = standards.checkStandard(copy, profile.standard);
      const severity: Severity = "error";
      for (const problem of report.problems) {
        const pages = problem.pages?.length ? problem.pages : [-1];
        pages.forEach((page, k) =>
          f.put(`standard:${problem.rule}:${problem.message}`, { check: "standard", severity, title: `${profile.standard}: ${problem.message}`, rule: problem.rule }, { page, detail: problem.message }, k ? 0 : problem.count),
        );
      }
    } finally {
      copy.destroy();
    }
  }
}

export function analyze(ctx: EngineContext, profile: PreflightProfile, stretch?: { first: number; count: number }): PreflightResult {
  ctx.checkAllowed("copy");
  const doc = ctx.doc();
  const pageCount = doc.countPages();
  const first = Math.max(0, Math.min(stretch?.first ?? 0, pageCount));
  const end = Math.min(pageCount, first + Math.max(0, stretch?.count ?? pageCount));
  useNames((name) => doc.newName(name));
  const f = new Findings(profile);
  const held: Gathered = { fonts: new Map(), pictures: new Map(), colorSpaces: new Set(), spots: new Set(), boxes: new Map() };
  if (first === 0) documentFindings(ctx, doc, profile, f);
  const cache: Cache = new Map();
  const qualities = new Map<number, number | null>();
  for (let i = first; i < end; i++) pageFindings(doc, i, f, held, cache, qualities);
  return {
    profile: profile.name,
    ...(profile.standard ? { standard: profile.standard } : {}),
    pageCount,
    first,
    analyzed: end - first,
    groups: f.result(),
    inventory: { fonts: [...held.fonts.values()], pictures: [...held.pictures.values()], colorSpaces: [...held.colorSpaces], spots: [...held.spots], boxes: [...held.boxes.values()] },
  };
}

export function preflightApi(ctx: EngineContext): PreflightApi {
  return {
    preflight: (profile, stretch) => analyze(ctx, profile, stretch),
    preflightFix: (fix) => applyFix(ctx, fix),
    preflightReport(result, documentName) {
      ctx.checkAllowed("copy");
      return reportPdf(ctx.mupdf, result, documentName);
    },
  };
}
