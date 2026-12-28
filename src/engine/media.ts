/// Media: the engine's part of audio and video: the clips a document carries or points to, playing them and adding new ones.
///
/// A new clip goes in as a Screen annotation with a rendition action (PDF 1.5),
/// with the file embedded in its media clip. That is chosen over a RichMedia
/// annotation (ExtensionLevel 3), which Acrobat plays through Flash-era
/// machinery and which fewer other readers know.
import type * as MuPDF from "mupdf";
import type { EngineContext } from "./context";
import type { MediaApi, MediaOptions, NewClip } from "./media-types";
import { mediaFormat, safeClipName } from "./media-formats";
import { annotActions, hasMedia, listed, mediaRenditions, readPage, rectOf, screenRendition, transformRect, type FoundClip, type Listed } from "./media-read";
import type { Matrix } from "./types";

type Obj = MuPDF.PDFObject;
type Doc = MuPDF.PDFDocument;

function invert([a, b, c, d, e, f]: Matrix): Matrix {
  const det = a * d - b * c;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

function withMatrix<T>(d: Doc, index: number, run: (matrix: Matrix) => T): T {
  const page = d.loadPage(index);
  try {
    return run(page.getTransform() as Matrix);
  } finally {
    page.destroy();
  }
}

function pageClips(d: Doc, index: number): FoundClip[] {
  const page = d.findPage(index);
  // Loading a page is slow and most have no clips: look at the list first.
  if (!hasMedia(listed(page))) return [];
  return withMatrix(d, index, (matrix) => readPage(page, index, matrix));
}

/**
 * MuPDF will not set the rectangle of a Screen annotation, so moving and
 * resizing one is done here: `change` moves the corners in page space. False
 * for any other kind of annotation.
 */
export function changeScreenRect(page: MuPDF.PDFPage, annot: MuPDF.PDFAnnotation, change: (points: [number, number][]) => [number, number][]): boolean {
  if (annot.getType() !== "Screen") return false;
  const object = annot.getObject();
  const matrix = page.getTransform() as Matrix;
  const [x0, y0, x1, y1] = transformRect(matrix, rectOf(object));
  const [a, b] = change([[x0, y0], [x1, y1]]);
  object.put("Rect", transformRect(invert(matrix), [a[0], a[1], b[0], b[1]]));
  return true;
}

// ---- Appearance ---------------------------------------------------------------------

/**
 * The picture an annotation of a clip shows: the poster fitted into black, or
 * else a drawn speaker for sound and a play mark for video. `rotate` is the
 * page's turn, undone here so that the picture stands upright on the page.
 */
function appearance(mupdf: typeof MuPDF, d: Doc, width: number, height: number, rotate: number, content: "video" | "audio", poster: Uint8Array | null): Obj {
  const n = (v: number) => (Math.round(v * 1000) / 1000).toString();
  const resources = d.newDictionary();
  let draw: string;
  if (poster) {
    const image = new mupdf.Image(poster);
    const scale = Math.min(width / image.getWidth(), height / image.getHeight());
    const [w, h] = [image.getWidth() * scale, image.getHeight() * scale];
    const pictures = d.newDictionary();
    // The reference is used as it comes: resolving a picture's object loses its data in a later full save.
    pictures.put("Poster", d.addImage(image));
    image.destroy();
    resources.put("XObject", pictures);
    draw = `0 g 0 0 ${n(width)} ${n(height)} re f q ${n(w)} 0 0 ${n(h)} ${n((width - w) / 2)} ${n((height - h) / 2)} cm /Poster Do Q`;
  } else {
    const s = Math.min(width, height);
    const [cx, cy] = [width / 2, height / 2];
    const at = (x: number, y: number) => `${n(cx + x * s)} ${n(cy + y * s)}`;
    if (content === "audio") {
      draw =
        `0.93 g 0.55 G 1 w 0.5 0.5 ${n(width - 1)} ${n(height - 1)} re B 0.2 g 0.2 G ` +
        `${at(-0.3, -0.1)} m ${at(-0.16, -0.1)} l ${at(0.02, -0.28)} l ${at(0.02, 0.28)} l ${at(-0.16, 0.1)} l ${at(-0.3, 0.1)} l f ` +
        `${n(Math.max(1, s * 0.045))} w 1 J ` +
        `${at(0.12, -0.12)} m ${at(0.2, -0.05)} ${at(0.2, 0.05)} ${at(0.12, 0.12)} c S ` +
        `${at(0.21, -0.23)} m ${at(0.37, -0.09)} ${at(0.37, 0.09)} ${at(0.21, 0.23)} c S`;
    } else {
      draw = `0.15 g 0 0 ${n(width)} ${n(height)} re f 0.9 g ${at(-0.12, -0.18)} m ${at(0.2, 0)} l ${at(-0.12, 0.18)} l f`;
    }
  }
  const matrix = ({ 90: [0, 1, -1, 0, 0, 0], 180: [-1, 0, 0, -1, 0, 0], 270: [0, -1, 1, 0, 0, 0] } as Record<number, number[]>)[rotate] ?? [1, 0, 0, 1, 0, 0];
  return d.addStream(draw, { Type: d.newName("XObject"), Subtype: d.newName("Form"), BBox: [0, 0, width, height], Matrix: matrix, Resources: resources });
}

function rotationOf(page: Obj): number {
  const turn = page.getInheritable("Rotate");
  return turn.isNumber() ? ((turn.asNumber() % 360) + 360) % 360 : 0;
}

/** Give an annotation its picture, sized to its rectangle. */
function show(mupdf: typeof MuPDF, d: Doc, page: Obj, annot: Obj, content: "video" | "audio", poster: Uint8Array | null) {
  const [x0, y0, x1, y1] = rectOf(annot);
  const rotate = rotationOf(page);
  const [w, h] = rotate % 180 ? [y1 - y0, x1 - x0] : [x1 - x0, y1 - y0];
  const states = d.newDictionary();
  states.put("N", appearance(mupdf, d, w, h, rotate, content, poster));
  annot.put("AP", states);
}

// ---- Writing ------------------------------------------------------------------------

function checkOptions(o: MediaOptions): MediaOptions {
  if (!(o.volume >= 0 && o.volume <= 1)) throw new Error("The volume is not in the permitted range.");
  if (!(Number.isInteger(o.repeat) && o.repeat >= 0)) throw new Error("The number of repeats must be a whole number.");
  return o;
}

function playParams(d: Doc, o: MediaOptions): Obj {
  const params = d.newDictionary();
  params.put("Type", d.newName("MediaPlayParams"));
  const best = d.newDictionary();
  best.put("V", d.newInteger(Math.round(o.volume * 100)));
  best.put("C", o.controls);
  best.put("F", d.newInteger(o.fit === "cover" ? 1 : o.fit === "fill" ? 2 : 0));
  best.put("RC", d.newInteger(o.repeat));
  params.put("BE", best);
  return params;
}

function renditionAction(d: Doc, annot: Obj, rendition: Obj): Obj {
  const action = d.newDictionary();
  action.put("Type", d.newName("Action"));
  action.put("S", d.newName("Rendition"));
  action.put("OP", d.newInteger(0));
  action.put("AN", annot);
  action.put("R", rendition);
  return action;
}

function setAutoPlay(d: Doc, screen: Listed, page: Obj, rendition: Obj, on: boolean) {
  const starts = (a: Obj) => a.isDictionary() && a.get("S").asName() === "Rendition" && [0, 4].includes(a.get("OP").isNumber() ? a.get("OP").asNumber() : 0);
  let more = screen.object.get("AA");
  if (!more.isDictionary()) {
    if (!on) return;
    screen.object.put("AA", d.newDictionary());
    more = screen.object.get("AA");
  }
  if (on) {
    if (!annotActions(screen.object).some((t) => (t.trigger === "PO" || t.trigger === "PV") && starts(t.action))) {
      more.put("PO", renditionAction(d, screen.object, rendition));
    }
    return;
  }
  for (const key of ["PO", "PV"]) if (starts(more.get(key))) more.delete(key);
  const open = page.get("AA", "O");
  if (starts(open) && open.get("AN").isIndirect() && open.get("AN").asIndirect() === screen.id) page.get("AA").delete("O");
}

/** The Screen annotation `id` of a page and its rendition, or a refusal. */
function editable(page: Obj, id: number): { screen: Listed; rendition: Obj } {
  const annots = listed(page);
  const screen = annots.find((a) => a.id === id && a.subtype === "Screen");
  const rendition = screen && screenRendition(screen, page, annots);
  if (!screen || !rendition || id < 0) throw new Error("The program cannot change this clip.");
  return { screen, rendition };
}

export function mediaApi(ctx: EngineContext): MediaApi {
  const { mupdf } = ctx;
  return {
    mediaClips(from, count) {
      const d = ctx.doc();
      const found = [];
      for (let index = Math.max(0, from); index < Math.min(from + count, d.countPages()); index++) {
        for (const clip of pageClips(d, index)) found.push({ ...clip, sources: clip.sources.map(({ load: _load, ...source }) => source) });
      }
      return found;
    },

    mediaData(page, id, source, toKeep) {
      if (toKeep) ctx.checkAllowed("copy");
      const d = ctx.doc();
      ctx.checkIndices([page], d.countPages());
      const wanted = pageClips(d, page).find((c) => c.id === id)?.sources[source];
      if (!wanted) throw new Error("That clip no longer exists.");
      if (!wanted.load) throw new Error("This clip is not in the document.");
      return { name: wanted.name, type: wanted.type, bytes: wanted.load() };
    },

    insertMedia(index, bounds, clip: NewClip, options, poster = null) {
      checkOptions(options);
      const format = mediaFormat(clip.name, clip.type) ?? (clip.url ? { type: "video/mp4", content: "video" as const } : null);
      if (!format) throw new Error(`${clip.name} is not a type of video or sound file that the program can use.`);
      const url = clip.url?.trim();
      if (url !== undefined && !/^https?:\/\/\S+$/i.test(url)) throw new Error("A linked clip must have a web address. The address must start with http:// or https://.");
      if (url === undefined && !clip.bytes?.length) throw new Error("That file is empty.");
      if (!(bounds[2] - bounds[0] >= 1 && bounds[3] - bounds[1] >= 1)) throw new Error("The area for the clip is too small.");
      return ctx.edit(
        format.content === "video" ? "Add video" : "Add sound",
        (d) => {
          ctx.checkIndices([index], d.countPages());
          const page = d.findPage(index);
          const name = safeClipName(clip.name, format.type);

          let file: Obj;
          if (url !== undefined) {
            file = d.newDictionary();
            file.put("Type", d.newName("Filespec"));
            file.put("FS", d.newName("URL"));
            file.put("F", d.newString(url));
          } else {
            const now = new Date();
            file = d.addEmbeddedFile(name, format.type, clip.bytes!, now, now, true);
          }

          const media = d.newDictionary();
          media.put("Type", d.newName("MediaClip"));
          media.put("S", d.newName("MCD"));
          media.put("N", d.newString(name));
          media.put("CT", d.newString(format.type));
          media.put("D", file);
          // Without leave to write a temporary file, Acrobat will not play an embedded clip.
          const permissions = d.newDictionary();
          permissions.put("Type", d.newName("MediaPermissions"));
          permissions.put("TF", d.newString("TEMPACCESS"));
          media.put("P", permissions);

          const made = d.newDictionary();
          made.put("Type", d.newName("Rendition"));
          made.put("S", d.newName("MR"));
          made.put("N", d.newString(name));
          made.put("C", d.addObject(media));
          made.put("P", playParams(d, options));
          const rendition = d.addObject(made);

          const dict = d.newDictionary();
          dict.put("Type", d.newName("Annot"));
          dict.put("Subtype", d.newName("Screen"));
          dict.put("Rect", withMatrix(d, index, (matrix) => transformRect(invert(matrix), bounds)));
          dict.put("P", page);
          dict.put("F", d.newInteger(mupdf.PDFAnnotation.IS_PRINT));
          dict.put("T", d.newString(name));
          const characteristics = d.newDictionary();
          if (rotationOf(page)) characteristics.put("R", d.newInteger(rotationOf(page)));
          dict.put("MK", characteristics);
          const annot = d.addObject(dict);
          annot.put("A", renditionAction(d, annot, rendition));
          show(mupdf, d, page, annot, format.content, poster);

          if (!page.get("Annots").isArray()) page.put("Annots", d.newArray());
          page.get("Annots").push(annot);
          if (options.autoPlay) setAutoPlay(d, { id: annot.asIndirect(), object: annot, subtype: "Screen" }, page, rendition, true);
        },
        false,
      );
    },

    setMediaOptions(index, id, options) {
      checkOptions(options);
      return ctx.edit(
        "Change clip options",
        (d) => {
          ctx.checkIndices([index], d.countPages());
          const page = d.findPage(index);
          const { screen, rendition } = editable(page, id);
          for (const media of mediaRenditions(rendition)) media.put("P", playParams(d, options));
          setAutoPlay(d, screen, page, rendition, options.autoPlay);
        },
        false,
      );
    },

    setMediaPoster(index, id, poster) {
      return ctx.edit(
        "Change clip image",
        (d) => {
          ctx.checkIndices([index], d.countPages());
          const page = d.findPage(index);
          const { screen } = editable(page, id);
          const content = pageClips(d, index).find((c) => c.id === id)?.content;
          show(mupdf, d, page, screen.object, content === "audio" ? "audio" : "video", poster);
        },
        false,
      );
    },
  };
}
