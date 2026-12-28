/// Reading a page's audio and video: Screen annotations with rendition
/// actions, RichMedia annotations, Movie annotations, Sound annotations and
/// sound actions. Everything comes from the dictionaries themselves, since
/// MuPDF has no calls for any of it.
import type * as MuPDF from "mupdf";
import type { MediaAnnotation, MediaClipInfo, MediaContent, MediaOperation, MediaOptions, MediaSource } from "./media-types";
import { extensionOf, mediaFormat, safeClipName } from "./media-formats";
import { soundToWav } from "./media-wav";
import type { Matrix, Rect } from "./types";

type Obj = MuPDF.PDFObject;

/** A source, and how to get its bytes when the document carries them. */
export interface FoundSource extends MediaSource {
  load: (() => Uint8Array) | null;
}
export interface FoundClip extends Omit<MediaClipInfo, "sources"> {
  sources: FoundSource[];
}

/** Far deeper than any real structure; stops a damaged file that nests without end. */
const MAX_DEPTH = 16;

export const textOf = (o: Obj) => (o.isString() ? o.asString() : o.isName() ? o.asName() : "");
const numberOr = (o: Obj, fallback: number) => (o.isNumber() ? o.asNumber() : fallback);
const booleanOr = (o: Obj, fallback: boolean) => (o.isBoolean() ? o.asBoolean() : fallback);
const clamp = (n: number) => Math.min(Math.max(n, 0), 1);
/** An entry of what may not be there: MuPDF's stand-in for a missing object cannot itself be asked for anything. */
const at = (o: Obj, ...path: (string | number)[]) => (o.isNull() ? o : o.get(...path));

export const DEFAULT_OPTIONS: MediaOptions = { volume: 1, repeat: 1, controls: false, autoPlay: false, fit: "contain" };

export function transformRect([a, b, c, d, e, f]: Matrix, [x0, y0, x1, y1]: Rect): Rect {
  const xs = [a * x0 + c * y0 + e, a * x1 + c * y1 + e, a * x0 + c * y1 + e, a * x1 + c * y0 + e];
  const ys = [b * x0 + d * y0 + f, b * x1 + d * y1 + f, b * x0 + d * y1 + f, b * x1 + d * y0 + f];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

export function rectOf(annot: Obj): Rect {
  const r = annot.get("Rect");
  const [a, b, c, d] = [0, 1, 2, 3].map((i) => numberOr(at(r, i), 0));
  return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
}

// ---- Files ---------------------------------------------------------------------

/** The stream of an embedded file specification, or null. */
function embedded(spec: Obj): Obj | null {
  const files = spec.get("EF");
  if (!files.isDictionary()) return null;
  for (const key of ["UF", "F", "Unix", "Mac", "DOS"]) {
    const stream = files.get(key);
    if (stream.isStream()) return stream;
  }
  return null;
}

const isUrl = (s: string) => /^[a-z][a-z0-9+.-]+:\/\//i.test(s);

/**
 * A source made from a file specification (a dictionary, or a bare string).
 * `stated` is the type the document gives; `base` a web address relative
 * names are under. Null when it is neither audio nor video.
 */
function fileSource(spec: Obj, stated = "", base = "", fallbackName = ""): FoundSource | null {
  let path = "";
  let url = false;
  let stream: Obj | null = null;
  if (spec.isString()) path = spec.asString();
  else if (spec.isDictionary()) {
    path = textOf(spec.get("UF")) || textOf(spec.get("F")) || textOf(spec.get("Unix")) || textOf(spec.get("Mac")) || textOf(spec.get("DOS"));
    url = spec.get("FS").asName() === "URL";
    stream = embedded(spec);
  } else return null;
  const name = path.split(/[?#]/)[0].split(/[\\/]/).pop() || fallbackName;
  const format = mediaFormat(name, stated || (stream ? textOf(stream.get("Subtype")) : ""));
  if (stream) {
    if (!format) return null;
    const size = stream.get("Params", "Size");
    const data = stream;
    return {
      name: safeClipName(name, format.type),
      ...format,
      size: size.isNumber() ? size.asNumber() : numberOr(stream.get("DL"), numberOr(stream.get("Length"), 0)),
      link: null,
      where: "embedded",
      load: () => {
        const buffer = data.readStream();
        const bytes = buffer.asUint8Array().slice();
        buffer.destroy();
        return bytes;
      },
    };
  }
  if (!path) return null;
  let link = path;
  if (base && !isUrl(path)) {
    try {
      link = new URL(path, base).href;
    } catch {
      // Not an address to build on: the name stands as it is.
    }
  }
  url ||= isUrl(link);
  // An address need not end in a file's name; the type stated, or video, will do.
  const kind = format ?? (url ? { type: stated || "video/mp4", content: stated.startsWith("audio/") ? ("audio" as const) : ("video" as const) } : null);
  if (!kind) return null;
  return { name: safeClipName(name, kind.type), ...kind, size: null, link, where: url ? "url" : "file", load: null };
}

// ---- Actions ---------------------------------------------------------------------

/** An action and those chained after it. */
function actions(action: Obj, depth = 0): Obj[] {
  if (depth > MAX_DEPTH || !action.isDictionary()) return [];
  const next = action.get("Next");
  const after = next.isArray() ? Array.from({ length: Math.min(next.length, MAX_DEPTH) }, (_, i) => next.get(i)) : [next];
  return [action, ...after.flatMap((n) => actions(n, depth + 1))];
}

export interface Triggered {
  /** "A", or the name of the additional action (PO, PV, U, ...). */
  trigger: string;
  action: Obj;
}

/** Every action of an annotation, with what sets it off. */
export function annotActions(annot: Obj): Triggered[] {
  const found = actions(annot.get("A")).map((action) => ({ trigger: "A", action }));
  const more = annot.get("AA");
  if (more.isDictionary()) {
    for (const trigger of ["PO", "PV", "U", "D", "E", "Fo"]) found.push(...actions(more.get(trigger)).map((action) => ({ trigger, action })));
  }
  return found;
}

const refersTo = (ref: Obj, id: number) => ref.isIndirect() && ref.asIndirect() === id;

const OPERATIONS: Record<number, MediaOperation> = { 0: "play", 1: "stop", 2: "pause", 3: "resume", 4: "play" };

/** An annotation of a page as its list holds it, with the number it goes by. */
export interface Listed {
  id: number;
  object: Obj;
  subtype: string;
}

export function listed(page: Obj): Listed[] {
  const list = page.get("Annots");
  if (!list.isArray()) return [];
  const found: Listed[] = [];
  for (let i = 0; i < list.length; i++) {
    const object = list.get(i);
    if (!object.isDictionary()) continue;
    found.push({ id: object.isIndirect() ? object.asIndirect() : -(i + 1), object, subtype: object.get("Subtype").asName() });
  }
  return found;
}

/**
 * The rendition a Screen annotation plays: from its own actions, else from
 * those of the page or of buttons on it that name it.
 */
export function screenRendition(screen: Listed, page: Obj, annots: Listed[]): Obj | null {
  const own = annotActions(screen.object).map((t) => t.action);
  const others = [...annots.filter((a) => a !== screen).flatMap((a) => annotActions(a.object).map((t) => t.action)), ...actions(page.get("AA", "O"))];
  for (const action of [...own, ...others.filter((a) => refersTo(a.get("AN"), screen.id))]) {
    if (action.get("S").asName() === "Rendition" && action.get("R").isDictionary()) return action.get("R");
  }
  return null;
}

/** The media renditions in a rendition: itself, or those a selector offers, in order. */
export function mediaRenditions(rendition: Obj, depth = 0): Obj[] {
  if (depth > MAX_DEPTH || !rendition.isDictionary()) return [];
  if (rendition.get("S").asName() !== "SR") return [rendition];
  const list = rendition.get("R");
  const inner = list.isArray() ? Array.from({ length: Math.min(list.length, 64) }, (_, i) => list.get(i)) : [list];
  return inner.flatMap((r) => mediaRenditions(r, depth + 1));
}

/** A value from a dictionary that keeps "must honour" and "best effort" halves. */
const honoured = (dict: Obj, key: string): Obj => {
  const must = dict.get("MH", key);
  if (!must.isNull()) return must;
  const best = dict.get("BE", key);
  return best.isNull() ? dict.get(key) : best;
};

function clipSource(clip: Obj, depth = 0): FoundSource | null {
  if (depth > MAX_DEPTH || !clip.isDictionary()) return null;
  // A section of another clip: play the whole of that one.
  if (clip.get("S").asName() === "MCS") return clipSource(clip.get("D"), depth + 1);
  return fileSource(clip.get("D"), textOf(clip.get("CT")), textOf(honoured(clip, "BU")), textOf(clip.get("N")));
}

function playParams(rendition: Obj): MediaOptions {
  const p = rendition.get("P");
  if (!p.isDictionary()) return { ...DEFAULT_OPTIONS };
  const fit = numberOr(honoured(p, "F"), 5);
  return {
    volume: clamp(numberOr(honoured(p, "V"), 100) / 100),
    repeat: Math.max(0, Math.round(numberOr(honoured(p, "RC"), 1))),
    controls: booleanOr(honoured(p, "C"), false),
    autoPlay: false,
    fit: fit === 1 ? "cover" : fit === 2 ? "fill" : "contain",
  };
}

// ---- RichMedia ---------------------------------------------------------------------

function nameTree(node: Obj, into: [string, Obj][] = [], depth = 0): [string, Obj][] {
  if (depth > MAX_DEPTH || !node.isDictionary()) return into;
  const names = node.get("Names");
  if (names.isArray()) for (let i = 0; i + 1 < names.length; i += 2) into.push([textOf(names.get(i)), names.get(i + 1)]);
  const kids = node.get("Kids");
  if (kids.isArray()) for (let i = 0; i < kids.length; i++) nameTree(kids.get(i), into, depth + 1);
  return into;
}

/** The dictionaries of an array. */
const list = (o: Obj): Obj[] => (o.isArray() ? Array.from({ length: Math.min(o.length, 256) }, (_, i) => o.get(i)).filter((entry) => entry.isDictionary()) : []);

/** The settings a video player SWF is given: "source=clip.mp4&volume=0.8&...". */
function flashVars(instance: Obj): URLSearchParams {
  const vars = instance.get("Params", "FlashVars");
  let text = textOf(vars);
  if (vars.isStream()) {
    const buffer = vars.readStream();
    text = buffer.asString();
    buffer.destroy();
  }
  return new URLSearchParams(text);
}

interface RichContent {
  content: MediaContent;
  sources: FoundSource[];
  options: MediaOptions;
}

function richMedia(annot: Obj): RichContent {
  const assets = nameTree(annot.get("RichMediaContent", "Assets"));
  const named = (name: string) => assets.find(([key]) => key === name)?.[1] ?? assets.find(([key]) => key.split("/").pop() === name.split("/").pop())?.[1];
  const nameOf = (spec: Obj) => textOf(at(spec, "UF")) || textOf(at(spec, "F"));
  const activation = annot.get("RichMediaSettings", "Activation");
  const configurations = list(annot.get("RichMediaContent", "Configurations"));
  // The configuration that activation names is played; the others are alternatives after it.
  const chosen = at(activation, "Configuration");
  if (chosen.isIndirect()) configurations.sort((a, b) => Number(refersTo(b, chosen.asIndirect())) - Number(refersTo(a, chosen.asIndirect())));
  const options: MediaOptions = { ...DEFAULT_OPTIONS, controls: true, autoPlay: ["PO", "PV"].includes(at(activation, "Condition").asName()) };
  const sources: FoundSource[] = [];
  let flash = false;
  let model = false;
  const add = (source: FoundSource | null) => {
    if (source && !sources.some((s) => s.name === source.name && s.link === source.link)) sources.push(source);
  };
  for (const configuration of configurations) {
    const kind = configuration.get("Subtype").asName();
    for (const instance of list(configuration.get("Instances"))) {
      const subtype = instance.get("Subtype").asName() || kind;
      const asset = instance.get("Asset");
      const assetName = nameOf(asset);
      if (subtype === "3D") model = true;
      else if (subtype === "Flash" || extensionOf(assetName) === "swf") {
        flash = true;
        const vars = flashVars(instance);
        const source = vars.get("source");
        if (source) {
          const spec = named(source);
          if (spec) add(fileSource(spec, "", "", source));
          else if (isUrl(source)) add(urlSource(source));
        } else if (/^(video|audio)player/i.test(assetName)) {
          for (const [name, spec] of assets) add(fileSource(spec, "", "", name));
        }
        const volume = Number(vars.get("volume") ?? NaN);
        if (Number.isFinite(volume)) options.volume = clamp(volume);
        if (vars.get("loop") === "true") options.repeat = 0;
        if (vars.get("autoPlay") === "false") options.autoPlay = false;
      } else add(fileSource(asset, "", "", assetName));
    }
    if (kind === "3D") model = true;
    if (kind === "Flash") flash = true;
  }
  const content: MediaContent = sources.length ? sources[0].content : model ? "3d" : flash ? "flash" : "unknown";
  return { content, sources: model && !sources.length ? [] : sources, options };
}

function urlSource(link: string): FoundSource {
  const name = link.split(/[?#]/)[0].split("/").pop() ?? "";
  const format = mediaFormat(name) ?? { type: "video/mp4", content: "video" as const };
  return { name: safeClipName(name, format.type), ...format, size: null, link, where: "url", load: null };
}

// ---- Movie and Sound ---------------------------------------------------------------

function movie(annot: Obj): { source: FoundSource | null; options: MediaOptions } {
  const file = annot.get("Movie", "F");
  // A movie's file may have no ending to go by; it is a video unless it says otherwise.
  let source = fileSource(file);
  if (!source && (file.isString() || file.isDictionary())) source = fileSource(file, "video/quicktime");
  const activation = annot.get("A");
  const set = activation.isDictionary() ? activation : null;
  const mode = set ? set.get("Mode").asName() : "";
  return {
    source,
    options: {
      ...DEFAULT_OPTIONS,
      // A volume below nought means muted.
      volume: set ? clamp(numberOr(set.get("Volume"), 1)) : 1,
      controls: set ? booleanOr(set.get("ShowControls"), false) : false,
      repeat: mode === "Repeat" || mode === "Palindrome" ? 0 : 1,
    },
  };
}

/** A sound object as a source: its samples as a WAV file, or the outside file it names. */
function soundSource(sound: Obj, name: string): FoundSource | null {
  if (!sound.isStream()) return null;
  const outside = sound.get("F");
  if (!outside.isNull()) return fileSource(outside, "audio/basic");
  const rate = numberOr(sound.get("R"), 0);
  const channels = numberOr(sound.get("C"), 1);
  const bits = numberOr(sound.get("B"), 8);
  const encoding = sound.get("E").isName() ? sound.get("E").asName() : "Raw";
  const compression = textOf(sound.get("CO"));
  const stored = numberOr(sound.get("DL"), numberOr(sound.get("Length"), 0));
  return {
    name: safeClipName(`${name}.wav`),
    type: "audio/wav",
    content: "audio",
    size: 44 + stored * (encoding === "muLaw" || encoding === "ALaw" ? 2 : 1),
    link: null,
    where: "embedded",
    load: () => {
      // The specification names no compression a sound may use, so none is known.
      if (compression) throw new Error(`This sound is compressed in a way this app does not know (${compression})`);
      const buffer = sound.readStream();
      const data = buffer.asUint8Array().slice();
      buffer.destroy();
      return soundToWav({ rate, channels, bits, encoding, data });
    },
  };
}

// ---- A page ------------------------------------------------------------------------

const NO_VIEW = 32;
const HIDDEN = 2;

/** Whether a page holds anything this feature looks at, without loading the page. */
export function hasMedia(annots: Listed[]): boolean {
  return annots.some(
    (a) => ["Screen", "RichMedia", "Movie", "Sound"].includes(a.subtype) || annotActions(a.object).some((t) => t.action.get("S").asName() === "Sound"),
  );
}

/** Buttons and links of the page that work the clip `id`. */
function controlsFor(id: number, annots: Listed[], bounds: (a: Obj) => Rect): MediaClipInfo["controls"] {
  const found: MediaClipInfo["controls"] = [];
  for (const other of annots) {
    if (other.id === id) continue;
    for (const { trigger, action } of annotActions(other.object)) {
      if (trigger !== "A" && trigger !== "U" && trigger !== "D") continue;
      const kind = action.get("S").asName();
      let op: MediaOperation | undefined;
      if (kind === "Rendition" && refersTo(action.get("AN"), id)) op = OPERATIONS[numberOr(action.get("OP"), -1)];
      if (kind === "Movie" && refersTo(action.get("Annotation"), id)) {
        op = ({ Play: "play", Stop: "stop", Pause: "pause", Resume: "resume" } as const)[action.get("Operation").asName() || "Play"];
      }
      if (op) {
        found.push({ bounds: bounds(other.object), op });
        break;
      }
    }
  }
  return found;
}

/**
 * The clips of one page. `page` is its dictionary, `number` its place in the
 * document and `matrix` takes PDF space to page space.
 */
export function readPage(page: Obj, number: number, matrix: Matrix): FoundClip[] {
  const annots = listed(page);
  const bounds = (a: Obj) => transformRect(matrix, rectOf(a));
  const found: FoundClip[] = [];
  const opening = actions(page.get("AA", "O"));
  for (const annot of annots) {
    const { id, object, subtype } = annot;
    const add = (annotation: MediaAnnotation, content: MediaContent, sources: (FoundSource | null)[], options: MediaOptions, editable = false) => {
      const usable = sources.filter((s): s is FoundSource => s !== null);
      found.push({
        id,
        page: number,
        annotation,
        content,
        bounds: bounds(object),
        title: textOf(object.get("T")) || textOf(object.get("Contents")) || usable[0]?.name || "",
        sources: usable,
        options,
        editable,
        hidden: (numberOr(object.get("F"), 0) & (HIDDEN | NO_VIEW)) !== 0,
        controls: controlsFor(id, annots, bounds),
      });
    };
    if (subtype === "Screen") {
      const rendition = screenRendition(annot, page, annots);
      // A Screen annotation with no rendition holds no clip: it may be worked by a script.
      if (!rendition) continue;
      const media = mediaRenditions(rendition);
      const sources = media.map((r) => clipSource(r.get("C")));
      const first = media[sources.findIndex((s) => s !== null)] ?? media[0];
      const options = first ? playParams(first) : { ...DEFAULT_OPTIONS };
      const opens = [...annotActions(object).filter((t) => t.trigger === "PO" || t.trigger === "PV").map((t) => t.action), ...opening.filter((a) => refersTo(a.get("AN"), id))];
      options.autoPlay = opens.some((a) => a.get("S").asName() === "Rendition" && [0, 4].includes(numberOr(a.get("OP"), 0)));
      const playable = sources.find((s) => s !== null);
      add("Screen", playable?.content ?? "unknown", sources, options, media.length > 0);
    } else if (subtype === "RichMedia") {
      const rich = richMedia(object);
      add("RichMedia", rich.content, rich.sources, rich.options);
    } else if (subtype === "Movie") {
      const { source, options } = movie(object);
      add("Movie", source?.content ?? "unknown", [source], options);
    } else if (subtype === "Sound") {
      add("Sound", "audio", [soundSource(object.get("Sound"), "sound")], { ...DEFAULT_OPTIONS, controls: true });
    } else {
      const sound = annotActions(object).find((t) => ["A", "U", "D"].includes(t.trigger) && t.action.get("S").asName() === "Sound")?.action;
      if (!sound) continue;
      const repeat = booleanOr(sound.get("Repeat"), false) ? 0 : 1;
      add("SoundAction", "audio", [soundSource(sound.get("Sound"), "sound")], { ...DEFAULT_OPTIONS, volume: clamp(numberOr(sound.get("Volume"), 1)), repeat });
    }
  }
  return found;
}
