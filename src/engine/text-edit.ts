/// Editing the text that is part of a page's own content.
///
/// A line is changed by removing its glyphs (MuPDF redaction) and drawing the
/// new text at the same baseline. Wherever the document's own font can draw a
/// character it is used, so an edited line looks like its neighbours; other
/// characters fall back to a standard font of similar style.
import type * as MuPDF from "mupdf";
import type { TextBox, TextFormat } from "./edit-types";
import { searchPages, type SearchOptions } from "./search";
import { MISSING_GLYPHS, type Point, type Quad, type TextLine, type TextParagraph, type TextPart, type TextRun, type TextStyle } from "./types";

type Lib = typeof MuPDF;

/** A run as read from the page, with what is needed to draw text like it. */
interface PageRun extends TextRun {
  /** The font's name as the page content gives it. */
  fontName: string;
  /** How far the run sits above the line's baseline, in points. */
  rise: number;
}

/** A line as read from the page, with its geometry along its own direction. */
export interface PageLine extends TextLine {
  runs: PageRun[];
  /** Unit vector along the baseline, in page space. */
  dir: Point;
  /** Extent along `dir` and across it, as distances from the page origin. */
  box: { a0: number; a1: number; p0: number; p1: number };
  /** Advance width from the origin to the end of the last character. */
  extent: number;
  /** True when the line appears to be set flush to a right margin. */
  justified: boolean;
  /** Center of every character, to test what a removal left behind. */
  centers: Point[];
  /** Which of the page's text blocks the line belongs to. */
  block: number;
  /** Width of the line's first word, and of a space in it (0 when it has none). */
  firstWord: number;
  space: number;
}

/** Consecutive lines that read as one paragraph. */
interface PageParagraph extends TextParagraph {
  runs: PageRun[];
  lines: PageLine[];
  dir: Point;
  /** Where lines start and end along `dir`, and the first line's extra indent. */
  left: number;
  right: number;
  indent: number;
  /** Distance between baselines. */
  pitch: number;
  justified: boolean;
  /** How the lines sit between `left` and `right`. */
  align: Align;
}

type Align = "left" | "center" | "right";

/** What replaceInPage did on one page. */
export interface PageReplaceResult {
  replaced: number;
  skipped: { match: string; reason: string }[];
}

/**
 * The parts that turn a line's or paragraph's runs into `edited`, for
 * replaceLine and replaceParagraph: text that is still there keeps its run,
 * and what was typed takes the run of the character before it (of the one
 * after it at the very start). Only one stretch is taken as changed, as one
 * edit in a text field gives.
 */
export function partsFromEdit(runs: readonly { text: string }[], edited: string): TextPart[] {
  const original = runs.map((r) => r.text).join("");
  const runAt: number[] = [];
  runs.forEach((r, i) => {
    for (let k = 0; k < r.text.length; k++) runAt.push(i);
  });
  let head = 0;
  const most = Math.min(original.length, edited.length);
  while (head < most && original[head] === edited[head]) head++;
  let tail = 0;
  while (tail < most - head && original[original.length - 1 - tail] === edited[edited.length - 1 - tail]) tail++;
  const parts: TextPart[] = [];
  const add = (text: string, run: number) => {
    const last = parts[parts.length - 1];
    if (!text) return;
    if (last && last.run === run) last.text += text;
    else parts.push({ text, run });
  };
  for (let i = 0; i < head; i++) add(original[i], runAt[i]);
  add(edited.slice(head, edited.length - tail), runAt[head ? head - 1 : 0] ?? 0);
  for (let i = original.length - tail; i < original.length; i++) add(original[i], runAt[i]);
  return parts;
}

/**
 * Parts with a change of look given to characters `start` up to `end` of
 * their joined text, on top of any change those characters already have.
 */
export function formatRange(parts: readonly TextPart[], start: number, end: number, format: TextFormat): TextPart[] {
  const out: TextPart[] = [];
  let at = 0;
  for (const part of parts) {
    const from = Math.min(Math.max(start - at, 0), part.text.length);
    const to = Math.min(Math.max(end - at, 0), part.text.length);
    const pieces: [string, boolean][] = [
      [part.text.slice(0, from), false],
      [part.text.slice(from, to), true],
      [part.text.slice(to), false],
    ];
    for (const [text, changed] of pieces) {
      if (!text) continue;
      const piece: TextPart = { text, run: part.run };
      if (changed) piece.format = { ...part.format, ...format };
      else if (part.format) piece.format = part.format;
      out.push(piece);
    }
    at += part.text.length;
  }
  return out;
}

/** One glyph of a font: the code that draws it and how far it advances. */
interface Glyph {
  code: number;
  /** Advance in text units (multiply by font size for points). */
  advance: number;
}

/** A font that text can be drawn with. */
interface Face {
  /** Resource name the font is given on the page. */
  key: string;
  ref: MuPDF.PDFObject;
  twoByte: boolean;
  glyph(ch: string): Glyph | null;
}

/** One character of new text, ready to draw. */
interface Item extends Glyph {
  face: Face;
  size: number;
  color: [number, number, number];
  rise: number;
  space: boolean;
}

const STANDARD_FONTS: Record<TextStyle["family"], [string, string, string, string]> = {
  sans: ["Helvetica", "Helvetica-Bold", "Helvetica-Oblique", "Helvetica-BoldOblique"],
  serif: ["Times-Roman", "Times-Bold", "Times-Italic", "Times-BoldItalic"],
  mono: ["Courier", "Courier-Bold", "Courier-Oblique", "Courier-BoldOblique"],
};

const standardFontName = (style: TextStyle) =>
  STANDARD_FONTS[style.family]?.[(style.bold ? 1 : 0) + (style.italic ? 2 : 0)] ?? "Helvetica";

/** Resource name prefix for the fonts this module adds to a page. */
const ADDED_KEY = "PdfEd-";
const ORIGINAL_KEY = "PdfEdO";

const SERIF_NAMES = /times|georgia|garamond|cambria|minion|palatino|antiqua|book|roman|serif|century|caslon|baskerville|cmr/i;
const MONO_NAMES = /courier|mono|consolas|menlo|typewriter/i;

const dot = (a: Point, b: Point) => a[0] * b[0] + a[1] * b[1];
const isSpace = (ch: string) => ch === " " || ch === " ";
const num = (n: number) => String(+n.toFixed(4));

export function createTextEditor(mupdf: Lib) {
  /** Fonts this module has copied into the open document, by name. */
  const added = new Map<string, MuPDF.PDFObject>();
  /** The same fonts by object number, to recognize them on a page. */
  const addedObjects = new Map<number, string>();
  /** Fonts supplied from outside for characters the standard fonts lack. */
  const fallbacks: { name: string; font: MuPDF.Font }[] = [];
  /** Set once a supplied font has been embedded: those are large until subsetted. */
  let usedFallback = false;
  /** What each of the document's own fonts can draw, by object number. */
  const probes = new Map<number, Map<string, Glyph> | null>();
  /**
   * A scratch document where standard fonts are built, to be copied into the
   * open one. Fonts are never added to the open document directly: MuPDF
   * remembers the fonts it has added to a document, and after an undo that
   * memory points at objects that no longer exist.
   */
  let source: { doc: MuPDF.PDFDocument; refs: Map<string, MuPDF.PDFObject> } | null = null;
  const standardFonts = new Map<string, MuPDF.Font>();
  const styleFlags = new Map<string, Pick<TextStyle, "family" | "bold" | "italic">>();

  /** Forget everything tied to the open document's current objects. */
  function reset() {
    added.clear();
    addedObjects.clear();
    probes.clear();
  }

  /** Offer a font (TrueType or OpenType data) for characters nothing else has. */
  function addFallbackFont(given: string, bytes: Uint8Array, index: number) {
    // The name is written into page content as it stands, where a space or a
    // letter outside ASCII would cut it short: font files on some systems have both.
    const name = given.replace(/[^A-Za-z0-9._-]/g, (c) => "_" + c.codePointAt(0)!.toString(16));
    if (fallbacks.some((f) => f.name === name)) return;
    fallbacks.push({ name, font: new mupdf.Font(name, bytes, index) });
  }

  /** Whether the document should have its fonts subsetted when saved. */
  function takeSubsetFlag() {
    const flag = usedFallback;
    usedFallback = false;
    return flag;
  }

  // ---- Reading ----------------------------------------------------------

  /** Embedded fonts often report no style flags, so the name is consulted too. */
  function flagsFor(font: MuPDF.Font, fontName: string) {
    let flags = styleFlags.get(fontName);
    if (!flags) {
      const name = fontName.replace(/^[A-Z]{6}\+/, "");
      const serif = (font.isSerif() || SERIF_NAMES.test(name)) && !/sans/i.test(name);
      flags = {
        family: font.isMono() || MONO_NAMES.test(name) ? "mono" : serif ? "serif" : "sans",
        bold: font.isBold() || /bold|black|heavy|semibold|demi/i.test(name),
        italic: font.isItalic() || /italic|oblique/i.test(name),
      };
      styleFlags.set(fontName, flags);
    }
    return flags;
  }

  function toRgb(color: number[]): [number, number, number] {
    if (color.length === 3) return [color[0], color[1], color[2]];
    if (color.length === 1) return [color[0], color[0], color[0]];
    if (color.length === 4) {
      const [c, m, y, k] = color;
      return [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)];
    }
    return [0, 0, 0];
  }

  interface RawChar {
    c: string;
    origin: Point;
    quad: MuPDF.Quad;
    fontName: string;
    style: TextStyle;
  }

  function buildLine(rawDir: Point, all: RawChar[], block: number): PageLine | null {
    let first = 0;
    let last = all.length;
    while (first < last && !all[first].c.trim()) first++;
    while (last > first && !all[last - 1].c.trim()) last--;
    const chars = all.slice(first, last);
    if (!chars.length) return null;

    const length = Math.hypot(rawDir[0], rawDir[1]) || 1;
    const dir: Point = [rawDir[0] / length, rawDir[1] / length];
    // Across the line, pointing down the page for ordinary horizontal text.
    const normal: Point = [-dir[1], dir[0]];
    let [a0, a1, p0, p1] = [Infinity, -Infinity, Infinity, -Infinity];
    const centers: Point[] = [];
    for (const { quad } of chars) {
      for (let i = 0; i < 8; i += 2) {
        const corner: Point = [quad[i], quad[i + 1]];
        a0 = Math.min(a0, dot(corner, dir));
        a1 = Math.max(a1, dot(corner, dir));
        p0 = Math.min(p0, dot(corner, normal));
        p1 = Math.max(p1, dot(corner, normal));
      }
      centers.push([(quad[0] + quad[6]) / 2, (quad[1] + quad[7]) / 2]);
    }
    const origin = chars[0].origin;
    const baseline = dot(origin, normal);
    const along = (quad: MuPDF.Quad) => [0, 2, 4, 6].map((i) => dot([quad[i], quad[i + 1]], dir));
    const gapAt = chars.findIndex((ch) => !ch.c.trim());
    const firstWord = Math.max(...chars.slice(0, gapAt < 0 ? chars.length : gapAt).flatMap((ch) => along(ch.quad))) - a0;
    const gap = gapAt < 0 ? null : along(chars[gapAt].quad);
    const space = gap ? Math.max(...gap) - Math.min(...gap) : 0;
    const at = (a: number, p: number): Point => [a * dir[0] + p * normal[0], a * dir[1] + p * normal[1]];
    const corners = [at(a0, p0), at(a1, p0), at(a0, p1), at(a1, p1)];
    const xs = corners.map((c) => c[0]);
    const ys = corners.map((c) => c[1]);

    const runs: PageRun[] = [];
    let runKey = "";
    for (const ch of chars) {
      const { style } = ch;
      const key = `${ch.fontName}|${style.size}|${style.color.join(",")}`;
      // Spaces never start a run of their own: they carry no visible style.
      if ((key !== runKey && ch.c.trim()) || !runs.length) {
        runKey = key;
        runs.push({
          text: "",
          style,
          fontName: ch.fontName,
          rise: ch.c.trim() ? baseline - dot(ch.origin, normal) : 0,
        });
      }
      runs[runs.length - 1].text += ch.c;
    }

    return {
      bounds: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
      quad: corners.flat() as Quad,
      origin,
      angle: (Math.atan2(dir[1], dir[0]) * 180) / Math.PI,
      text: runs.map((r) => r.text).join(""),
      runs,
      dir,
      box: { a0, a1, p0, p1 },
      extent: a1 - dot(origin, dir),
      justified: false,
      centers,
      block,
      firstWord,
      space,
    };
  }

  /** Every line of the page's own text, whatever direction it runs in. */
  function readLines(page: MuPDF.PDFPage): PageLine[] {
    const text = page.toStructuredText("preserve-whitespace");
    const lines: PageLine[] = [];
    let dir: Point = [1, 0];
    let chars: RawChar[] | null = null;
    let block = 0;
    const finish = () => {
      const line = chars && buildLine(dir, chars, block);
      if (line) lines.push(line);
      chars = null;
    };
    try {
      text.walk({
        beginTextBlock() {
          block++;
        },
        beginLine(_bounds, wmode, direction) {
          finish();
          // Vertical writing is not handled.
          if (wmode === 0) {
            dir = direction;
            chars = [];
          }
        },
        onChar(c, origin, font, size, quad, color) {
          if (!chars || !(size > 0)) return;
          const fontName = font.getName();
          chars.push({
            c,
            origin,
            quad,
            fontName,
            style: { ...flagsFor(font, fontName), size, color: toRgb(color) },
          });
        },
      });
      finish();
    } finally {
      text.destroy();
    }

    // A line counts as justified when it ends where at least two other lines
    // running the same way end, and has word spaces to stretch.
    for (const line of lines) {
      const spaces = [...line.text].filter(isSpace).length;
      if (spaces < 2) continue;
      const ending = lines.filter(
        (other) =>
          other !== line && dot(other.dir, line.dir) > 0.999 && Math.abs(other.box.a1 - line.box.a1) < 1,
      );
      line.justified = ending.length >= 2;
    }
    return lines;
  }

  const toPublic = ({ bounds, quad, origin, angle, text, runs }: PageLine): TextLine => ({
    bounds,
    quad,
    origin,
    angle,
    text,
    runs: runs.map(({ text: runText, style }) => ({ text: runText, style })),
  });

  const normalOf = (dir: Point): Point => [-dir[1], dir[0]];
  const sameStyle = (a: PageRun, b: PageRun) =>
    a.fontName === b.fontName && a.style.size === b.style.size && a.rise === b.rise &&
    a.style.color.every((v, i) => v === b.style.color[i]);

  /** Group a page's lines into paragraphs: runs of evenly spaced lines in one column. */
  function buildParagraphs(lines: PageLine[]): PageParagraph[] {
    // Each block's right-hand edge shows which lines stop short of it.
    const blockRight = new Map<number, number>();
    for (const l of lines) blockRight.set(l.block, Math.max(blockRight.get(l.block) ?? -Infinity, l.box.a1));

    const mid = (l: PageLine) => (l.box.a0 + l.box.a1) / 2;
    const wide = (l: PageLine) => l.box.a1 - l.box.a0;
    const ragged = (all: PageLine[]) => all.some((l) => Math.abs(l.box.a0 - all[0].box.a0) > 1.5);
    const centred = (all: PageLine[]) => ragged(all) && all.every((l) => Math.abs(mid(l) - mid(all[0])) < 0.75);
    const flushRight = (all: PageLine[]) => ragged(all) && all.every((l) => Math.abs(l.box.a1 - all[0].box.a1) < 0.75);

    const groups: PageLine[][] = [];
    const aligns: Align[] = [];
    for (const line of lines) {
      const group = groups[groups.length - 1];
      const prev = group?.[group.length - 1];
      let joins = false;
      // MuPDF's blocks split at indents, so lines may join across them when
      // the geometry fits.
      if (prev && dot(prev.dir, line.dir) > 0.999) {
        const normal = normalOf(prev.dir);
        const size = prev.runs[0].style.size;
        const gap = dot(line.origin, normal) - dot(prev.origin, normal);
        const height = prev.box.p1 - prev.box.p0;
        const pitch = group.length > 1 ? dot(prev.origin, normal) - dot(group[group.length - 2].origin, normal) : gap;
        const right = blockRight.get(prev.block) ?? prev.box.a1;
        const spaced =
          gap > height * 0.5 && gap < height * 1.8 &&
          Math.abs(gap - pitch) < pitch * 0.2 &&
          Math.abs(line.runs[0].style.size - size) < size * 0.05;
        // Whether the line's first word would have gone on the line before
        // it, within a width: if not, the line break is one of wrapping.
        const wordSpace = prev.space || line.space || size * 0.25;
        const wrapped = (width: number) => wide(prev) + wordSpace + line.firstWord > width - 0.1;
        const all = [...group, line];
        // Lines set about a common middle, or flush to the right, are one
        // paragraph while each break is one of wrapping.
        const widest = Math.max(...all.map(wide));
        const shaped: Align | null = !spaced || !wrapped(widest)
          ? null
          : centred(all) ? "center" : flushRight(all) ? "right" : null;
        if (shaped === "center" || (shaped === "right" && aligns[aligns.length - 1] === "right")) {
          aligns[aligns.length - 1] = shaped;
          group.push(line);
          continue;
        }
        joins =
          spaced &&
          aligns[aligns.length - 1] === "left" &&
          // A line that stops well short of the margin ends its paragraph,
          // unless the next line's first word would not have fitted on it…
          (prev.box.a1 > right - Math.max(size * 2, (right - prev.box.a0) * 0.05) || wrapped(widest)) &&
          // …and an indented line starts a new one.
          line.box.a0 < group[0].box.a0 + size * 0.5 + (group.length === 1 ? size * 4 : 0) &&
          // The lines must share a column.
          line.box.a0 > group[0].box.a0 - size * 4 && line.box.a0 < prev.box.a1 &&
          line.box.a0 < Math.min(...group.slice(1).map((l) => l.box.a0), Infinity) + size * 0.5;
        if (!joins && shaped === "right") {
          aligns[aligns.length - 1] = shaped;
          joins = true;
        }
      }
      if (joins) group.push(line);
      else {
        groups.push([line]);
        aligns.push("left");
      }
    }

    return groups.map((group, groupIndex): PageParagraph => {
      let align = aligns[groupIndex];
      // Lines that all end together but start apart are flush right, where
      // an indented first line alone would leave the others starting together.
      if (align === "left" && flushRight(group) && (group.length === 2 || ragged(group.slice(1)))) align = "right";
      const first = group[0];
      const { dir } = first;
      const normal = normalOf(dir);
      const rest = group.slice(1);
      const left = align !== "left" ? Math.min(...group.map((l) => l.box.a0)) : rest.length ? Math.min(...rest.map((l) => l.box.a0)) : first.box.a0;
      // A lone line may be widened up to its block's edge.
      const right = rest.length
        ? Math.max(...group.map((l) => l.box.a1))
        : Math.max(first.box.a1, blockRight.get(first.block) ?? first.box.a1);
      const p0 = first.box.p0;
      const p1 = group[group.length - 1].box.p1;
      const a0 = Math.min(left, first.box.a0);
      const at = (a: number, p: number): Point => [a * dir[0] + p * normal[0], a * dir[1] + p * normal[1]];
      const corners = [at(a0, p0), at(right, p0), at(a0, p1), at(right, p1)];
      const xs = corners.map((c) => c[0]);
      const ys = corners.map((c) => c[1]);
      const size = first.runs[0].style.size;
      const pitch = rest.length
        ? (dot(group[group.length - 1].origin, normal) - dot(first.origin, normal)) / rest.length
        : size * 1.2;

      // Join the lines' runs into one text. A word hyphenated across lines
      // is rejoined; otherwise lines are separated by a space.
      const runs: PageRun[] = [];
      group.forEach((line, i) => {
        for (const run of line.runs) {
          const last = runs[runs.length - 1];
          if (last && sameStyle(last, run)) last.text += run.text;
          else runs.push({ ...run });
        }
        const next = group[i + 1];
        const last = runs[runs.length - 1];
        if (!next) return;
        if (/[a-z]-$/.test(last.text) && /^[a-z]/.test(next.text)) last.text = last.text.slice(0, -1);
        else if (!last.text.endsWith(" ")) last.text += " ";
      });

      const body = group.slice(0, -1);
      return {
        bounds: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
        quad: corners.flat() as Quad,
        origin: first.origin,
        angle: first.angle,
        text: runs.map((r) => r.text).join(""),
        runs,
        lineCount: group.length,
        lines: group,
        dir,
        left,
        right,
        indent: rest.length && align === "left" ? first.box.a0 - left : 0,
        pitch,
        justified: align === "left" && body.length > 0 && body.filter((l) => l.justified).length * 2 >= body.length,
        align,
      };
    });
  }

  const paragraphToPublic = ({ bounds, quad, origin, angle, text, runs, lineCount }: PageParagraph): TextParagraph => ({
    bounds,
    quad,
    origin,
    angle,
    text,
    lineCount,
    runs: runs.map(({ text: runText, style }) => ({ text: runText, style })),
  });

  const readParagraphs = (page: MuPDF.PDFPage) => buildParagraphs(readLines(page));

  // ---- Fonts ------------------------------------------------------------

  function standardFace(d: MuPDF.PDFDocument, name: string): Face {
    let font = standardFonts.get(name);
    if (!font) {
      font = new mupdf.Font(name);
      standardFonts.set(name, font);
    }
    return embeddedFace(d, name, font);
  }

  /** A whole font embedded by this module, addressed by glyph number. */
  function embeddedFace(d: MuPDF.PDFDocument, name: string, font: MuPDF.Font): Face {
    let ref = added.get(name);
    if (!ref) {
      source ??= { doc: new mupdf.PDFDocument(), refs: new Map() };
      let built = source.refs.get(name);
      if (!built) {
        // Embedded with a Unicode mapping, so any character the font has can
        // be used and the new text stays searchable and copyable.
        built = source.doc.addFont(font);
        source.refs.set(name, built);
      }
      ref = d.graftObject(built);
      added.set(name, ref);
      addedObjects.set(ref.asIndirect(), name);
    }
    return {
      key: ADDED_KEY + name,
      ref,
      twoByte: true,
      glyph(ch) {
        const code = font.encodeCharacter(ch);
        return code ? { code, advance: font.advanceGlyph(code) } : null;
      },
    };
  }

  const PROBE = { cols: 32, cell: 48, size: 16, inset: 8 };

  /** Draw each code of a font once per grid cell on a scratch page. */
  function probePage(scratch: MuPDF.PDFDocument, font: MuPDF.PDFObject, codes: number[], twoByte: boolean, pairs: boolean) {
    const { cols, cell, size, inset } = PROBE;
    const rows = Math.ceil(codes.length / cols);
    const fonts = scratch.newDictionary();
    fonts.put("F", font);
    const resources = scratch.newDictionary();
    resources.put("Font", fonts);
    const ops = [`BT /F ${size} Tf`];
    codes.forEach((code, i) => {
      const x = (i % cols) * cell + inset;
      const y = (rows - Math.floor(i / cols)) * cell - cell * 0.7;
      const hex = code.toString(16).padStart(twoByte ? 4 : 2, "0");
      ops.push(`1 0 0 1 ${x} ${y} Tm <${pairs ? hex + hex : hex}> Tj`);
    });
    ops.push("ET");
    const pageObj = scratch.addPage([0, 0, cols * cell, rows * cell], 0, resources, ops.join("\n"));
    scratch.insertPage(-1, pageObj);
    return { page: scratch.loadPage(scratch.countPages() - 1), rows };
  }

  /**
   * Work out which characters one of the document's own fonts can draw, and
   * with which codes, by drawing every code on a scratch page: MuPDF reports
   * the character each code stands for, and rendering shows whether a glyph
   * is really there (subset fonts keep only the glyphs the document used).
   */
  function probeFont(font: MuPDF.PDFObject): Map<string, Glyph> | null {
    const subtype = font.get("Subtype").isName() ? font.get("Subtype").asName() : "";
    let twoByte = false;
    if (subtype === "Type0") {
      const encoding = font.get("Encoding");
      if (!encoding.isName() || encoding.asName() !== "Identity-H") return null;
      twoByte = true;
    } else if (!["Type1", "TrueType", "MMType1"].includes(subtype)) {
      return null;
    }

    const { cols, cell, size, inset } = PROBE;
    const scratch = new mupdf.PDFDocument();
    try {
      const copy = scratch.graftObject(font);
      // Pass 1: what each code means and how far it advances. Codes are
      // drawn twice so the second glyph's position gives the advance.
      const found: { code: number; ch: string; advance: number }[] = [];
      const total = twoByte ? 65536 : 256;
      const chunk = 4096;
      for (let start = 0; start < total; start += chunk) {
        const codes = Array.from({ length: Math.min(chunk, total - start) }, (_, i) => start + i);
        const { page, rows } = probePage(scratch, copy, codes, twoByte, true);
        const firsts = new Map<number, { gid: number; uni: number; x: number }>();
        const device = new mupdf.Device({
          fillText(text: MuPDF.Text) {
            text.walk({
              showGlyph(_font, trm, gid, uni) {
                const col = Math.floor((trm[4] - inset + 0.01) / cell);
                const row = rows - 1 - Math.floor(trm[5] / cell);
                const index = row * cols + col;
                const firstGlyph = firsts.get(index);
                if (!firstGlyph) {
                  firsts.set(index, { gid, uni, x: trm[4] });
                } else if (gid && firstGlyph.uni >= 32 && firstGlyph.uni !== 0xfffd && codes[index] !== undefined) {
                  found.push({
                    code: codes[index],
                    ch: String.fromCodePoint(firstGlyph.uni),
                    advance: (trm[4] - firstGlyph.x) / size,
                  });
                  firsts.set(index, { gid: 0, uni: 0, x: 0 });
                }
              },
            });
          },
        });
        try {
          page.run(device, mupdf.Matrix.identity);
          device.close();
        } finally {
          device.destroy();
          page.destroy();
        }
      }

      // Pass 2: render the candidates and keep those that leave ink. A shape
      // shared by several codes is the font's "missing glyph" box.
      const glyphs = new Map<string, Glyph>();
      const inked: { entry: (typeof found)[number]; hash: number }[] = [];
      const shapes = new Map<number, number>();
      for (let start = 0; start < found.length; start += 1024) {
        const batch = found.slice(start, start + 1024);
        const { page } = probePage(scratch, copy, batch.map((f) => f.code), twoByte, false);
        const pixmap = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false);
        try {
          const pixels = pixmap.getPixels();
          const stride = pixmap.getStride();
          batch.forEach((entry, i) => {
            const left = (i % cols) * cell;
            const top = Math.floor(i / cols) * cell;
            let ink = 0;
            let hash = 0;
            for (let y = 0; y < cell; y++) {
              for (let x = 0; x < cell; x++) {
                if (pixels[(top + y) * stride + left + x] < 200) {
                  ink++;
                  hash = (hash * 31 + x * 53 + y) | 0;
                }
              }
            }
            if (isSpace(entry.ch)) {
              if (!glyphs.has(" ")) glyphs.set(" ", entry);
            } else if (ink) {
              inked.push({ entry, hash });
              shapes.set(hash, (shapes.get(hash) ?? 0) + 1);
            }
          });
        } finally {
          pixmap.destroy();
          page.destroy();
        }
      }
      for (const { entry, hash } of inked) {
        if ((shapes.get(hash) ?? 0) < 3 && !glyphs.has(entry.ch)) glyphs.set(entry.ch, entry);
      }
      return glyphs;
    } catch {
      return null;
    } finally {
      scratch.destroy();
    }
  }

  /** The fonts a page's content can name, with their base font names. */
  function pageFontEntries(page: MuPDF.PDFPage) {
    const entries: { key: string; ref: MuPDF.PDFObject; base: string }[] = [];
    const fonts = page.getObject().getInheritable("Resources").get("Font");
    if (!fonts.isDictionary()) return entries;
    fonts.forEach((value, key) => {
      const base = value.get("BaseFont");
      if (value.isIndirect() && base.isName()) entries.push({ key: String(key), ref: value, base: base.asName() });
    });
    return entries;
  }

  /** The font a run on the page was drawn with, if text can be added in it. */
  function originalFace(d: MuPDF.PDFDocument, entries: ReturnType<typeof pageFontEntries>, run: PageRun): Face | null {
    // MuPDF truncates long font names, so only the start is compared.
    const matches = entries.filter((e) => e.base.slice(0, 31) === run.fontName.slice(0, 31));
    const objects = new Set(matches.map((e) => e.ref.asIndirect()));
    if (objects.size !== 1) return null;
    const { ref } = matches[0];
    const object = ref.asIndirect();
    // A font this module added since the document was opened is whole, and
    // is drawn with directly. (After a save it may have been subsetted, so
    // it is then examined like any other font.)
    const name = addedObjects.get(object);
    if (name) {
      const supplied = fallbacks.find((f) => f.name === name);
      return supplied ? embeddedFace(d, name, supplied.font) : standardFace(d, name);
    }
    if (!probes.has(object)) probes.set(object, probeFont(ref));
    const glyphs = probes.get(object);
    if (!glyphs) return null;
    const twoByte = ref.get("Subtype").asName() === "Type0";
    return { key: ORIGINAL_KEY + object, ref, twoByte, glyph: (ch) => glyphs.get(ch) ?? null };
  }

  // ---- Writing ----------------------------------------------------------

  /** A run's style with a part's changes made to it. */
  function styleOf(run: PageRun, format: TextFormat | undefined): TextStyle {
    if (!format) return run.style;
    return {
      family: format.family ?? run.style.family,
      bold: format.bold ?? run.style.bold,
      italic: format.italic ?? run.style.italic,
      size: format.size !== undefined && format.size > 0 ? format.size : run.style.size,
      color: format.color ?? run.style.color,
    };
  }

  const sameFace = (a: TextStyle, b: TextStyle) => a.family === b.family && a.bold === b.bold && a.italic === b.italic;

  /**
   * Choose a font and code for every character of a text in one style: the
   * given font of the document where it has the character, then the standard
   * font of the style, then the fonts supplied from outside.
   */
  function place(
    d: MuPDF.PDFDocument,
    items: Item[],
    missing: Set<string>,
    text: string,
    style: TextStyle,
    rise: number,
    original: Face | null,
  ) {
    let fallback: Face | null = null;
    for (const ch of text) {
      let face = original;
      let glyph = original?.glyph(ch) ?? null;
      if (!glyph) {
        fallback ??= standardFace(d, standardFontName(style));
        face = fallback;
        glyph = fallback.glyph(ch);
      }
      if (!glyph) {
        for (const supplied of fallbacks) {
          if (!supplied.font.encodeCharacter(ch)) continue;
          face = embeddedFace(d, supplied.name, supplied.font);
          glyph = face.glyph(ch);
          usedFallback = true;
          break;
        }
      }
      if (!glyph || !face) {
        missing.add(ch);
        continue;
      }
      items.push({ ...glyph, face, size: style.size, color: style.color, rise, space: isSpace(ch) });
    }
  }

  /** Choose a font and code for every character of the new text. */
  function resolve(d: MuPDF.PDFDocument, runs: PageRun[], parts: TextPart[], originals: (Face | null)[]): Item[] {
    const items: Item[] = [];
    const missing = new Set<string>();
    for (const part of parts) {
      const index = Math.min(Math.max(0, Math.trunc(part.run) || 0), runs.length - 1);
      const run = runs[index];
      const style = styleOf(run, part.format);
      let original = originals[index];
      if (!sameFace(style, run.style)) {
        // Another face was asked for: one of the text's other runs may have it.
        const other = runs.findIndex((r) => sameFace(r.style, style));
        original = other < 0 ? null : originals[other];
      }
      const rise = style.size === run.style.size ? run.rise : (run.rise * style.size) / run.style.size;
      place(d, items, missing, part.text, style, rise, original);
    }
    // Reported in a form the app can act on, by supplying a font and retrying.
    if (missing.size) throw new Error(MISSING_GLYPHS + [...missing].join(""));
    return items;
  }

  const widthOf = (items: Item[]) => items.reduce((w, item) => w + item.advance * item.size, 0);

  /**
   * Content stream operators that draw items along a baseline. With a
   * `target` width the word spaces are stretched (or slightly squeezed) to
   * reach it, unless the text is too different in length.
   */
  function operators(page: MuPDF.PDFPage, dir: Point, origin: Point, items: Item[], target: number | null): string {
    const natural = widthOf(items);
    const spaces = items.filter((item) => item.space).length;
    const stretch =
      target !== null && spaces > 0 && natural > target * 0.75 && natural < target * 1.06
        ? (target - natural) / spaces
        : 0;

    const [dx, dy] = dir;
    // Page space has y running down; a text matrix that is upright there is
    // mapped through the page's transform into the PDF's own coordinates.
    const upright: MuPDF.Matrix = [dx, dy, dy, -dx, origin[0], origin[1]];
    const matrix = mupdf.Matrix.concat(upright, mupdf.Matrix.invert(page.getTransform()));
    const out = ["q BT", `${matrix.map(num).join(" ")} Tm`];
    let array = "";
    let open = false;
    let previous: Item | null = null;
    const flush = () => {
      if (open) array += ">";
      if (array) out.push(`[${array}] TJ`);
      array = "";
      open = false;
    };
    for (const item of items) {
      const p: Item | null = previous;
      if (!p || p.face.key !== item.face.key || p.size !== item.size || p.rise !== item.rise || p.color !== item.color) {
        flush();
        out.push(
          `/${item.face.key} ${num(item.size)} Tf`,
          `${item.color.map(num).join(" ")} rg`,
          `${num(item.rise)} Ts`,
        );
      }
      previous = item;
      if (!open) array += "<";
      open = true;
      array += item.code.toString(16).padStart(item.face.twoByte ? 4 : 2, "0");
      if (item.space && stretch) {
        array += `>${num((-stretch / item.size) * 1000)}`;
        open = false;
      }
    }
    flush();
    out.push("ET Q");
    return out.join("\n");
  }

  /** Break items into lines no wider than allowed, at spaces. */
  function wrap(items: Item[], widthFor: (line: number) => number): Item[][] {
    const lines: Item[][] = [];
    let line: Item[] = [];
    let word: Item[] = [];
    const place = () => {
      if (!word.length) return;
      const spaced = line.length ? [...line, ...word] : word.filter((_, i) => i > 0 || !word[0].space);
      const fits = widthOf(spaced.filter((_, i) => i < spaced.length)) <= widthFor(lines.length) + 0.01;
      if (fits || !line.length) {
        line = spaced;
      } else {
        lines.push(line);
        line = word[0].space ? word.slice(1) : word;
      }
      word = [];
    };
    for (const item of items) {
      // A word carries the space before it, dropped at the start of a line.
      if (item.space) {
        place();
        word = [item];
      } else {
        word.push(item);
      }
    }
    place();
    if (line.length) lines.push(line);
    return lines.map((l) => {
      let end = l.length;
      while (end > 0 && l[end - 1].space) end--;
      return l.slice(0, end);
    });
  }

  /**
   * As wrap, for text in a box: a word wider than the box is broken inside
   * the word, and spaces are kept as they are within a line.
   */
  function wrapBreaking(items: Item[], widthFor: (line: number) => number): Item[][] {
    const lines: Item[][] = [];
    let line: Item[] = [];
    let used = 0;
    const end = () => {
      lines.push(line);
      line = [];
      used = 0;
    };
    let i = 0;
    while (i < items.length) {
      let j = i;
      while (j < items.length && items[j].space) j++;
      let k = j;
      while (k < items.length && !items[k].space) k++;
      const gap = items.slice(i, j);
      const word = items.slice(j, k);
      i = k;
      if (!word.length) break;
      const width = widthOf(word);
      const before = line.length ? widthOf(gap) : 0;
      if (line.length && used + before + width <= widthFor(lines.length) + 0.01) {
        line.push(...gap, ...word);
        used += before + width;
        continue;
      }
      if (line.length) end();
      if (width <= widthFor(lines.length) + 0.01) {
        line = word;
        used = width;
        continue;
      }
      for (const item of word) {
        const advance = item.advance * item.size;
        if (line.length && used + advance > widthFor(lines.length) + 0.01) end();
        line.push(item);
        used += advance;
      }
    }
    if (line.length) lines.push(line);
    return lines;
  }

  /** Operators for wrapped lines set between two edges at a line pitch. */
  function layout(
    page: MuPDF.PDFPage,
    lines: Item[][],
    at: { dir: Point; left: number; width: number; indent: number; baseline: number; pitch: number; align: Align; justified: boolean },
  ): string {
    const { dir } = at;
    const normal = normalOf(dir);
    const ops: string[] = [];
    lines.forEach((lineItems, i) => {
      if (!lineItems.length) return;
      const available = i === 0 ? at.width - at.indent : at.width;
      const slack = at.width - widthOf(lineItems);
      const a =
        at.align === "left" ? at.left + (i === 0 ? at.indent : 0) : at.left + (at.align === "center" ? slack / 2 : slack);
      const p = at.baseline + i * at.pitch;
      const origin: Point = [a * dir[0] + p * normal[0], a * dir[1] + p * normal[1]];
      // Every line but the last is set flush when the paragraph was.
      const target = at.justified && i < lines.length - 1 ? available : null;
      ops.push(operators(page, dir, origin, lineItems, target));
    });
    return ops.join("\n");
  }

  /** Names of the XObjects (forms and images) a page draws, in drawing order. */
  function drawnXObjects(page: MuPDF.PDFPage): string[] {
    const contents = page.getObject().get("Contents");
    const streams: MuPDF.PDFObject[] = [];
    if (contents.isArray()) for (let i = 0; i < contents.length; i++) streams.push(contents.get(i));
    else if (contents.isStream()) streams.push(contents);
    const content = streams.map((stream) => stream.readStream().asString()).join("\n");
    return [...content.matchAll(/\/([^\s/[\]<>()]+)\s+Do\b/g)].map((match) => match[1]);
  }

  const resources = (page: MuPDF.PDFPage) => page.getObject().getInheritable("Resources");

  /** The middle band of a line, as a quad. Removing text by this band rather
   *  than the line's whole box leaves tightly set neighbouring lines alone. */
  function band(line: PageLine) {
    const { a0, a1, p0, p1 } = line.box;
    const inset = (p1 - p0) * 0.3;
    const range = { a0: a0 - 0.5, a1: a1 + 0.5, p0: p0 + inset, p1: p1 - inset };
    const normal: Point = [-line.dir[1], line.dir[0]];
    const at = (a: number, p: number) => [a * line.dir[0] + p * normal[0], a * line.dir[1] + p * normal[1]];
    const quad = [at(range.a0, range.p0), at(range.a1, range.p0), at(range.a0, range.p1), at(range.a1, range.p1)].flat();
    const contains = (point: Point) => {
      const a = dot(point, line.dir);
      const p = dot(point, normal);
      return a > range.a0 && a < range.a1 && p > range.p0 && p < range.p1;
    };
    return { quad: quad as MuPDF.Quad, contains };
  }

  /**
   * Remove the page's own text inside a quad. MuPDF does this by rewriting
   * the page, and in passing it replaces every form the page draws (headers,
   * footers, logos) with a clipped copy that can lose text. Those forms are
   * pointed back at the originals afterwards.
   */
  function removeText(page: MuPDF.PDFPage, quads: MuPDF.Quad[]) {
    const namesBefore = drawnXObjects(page);
    const dictBefore = resources(page).get("XObject");
    const originals = namesBefore.map((name) => dictBefore.get(name));

    const redaction = page.createAnnotation("Redact");
    redaction.setQuadPoints(quads);
    redaction.destroy();
    page.applyRedactions(
      false,
      mupdf.PDFPage.REDACT_IMAGE_NONE,
      mupdf.PDFPage.REDACT_LINE_ART_NONE,
      mupdf.PDFPage.REDACT_TEXT_REMOVE,
    );

    const namesAfter = drawnXObjects(page);
    const dictAfter = resources(page).get("XObject");
    // If the page no longer draws the same number of things, the names cannot
    // be matched up; the caller's check for damaged text decides what happens.
    if (namesAfter.length !== namesBefore.length || !dictAfter.isDictionary()) return;
    namesAfter.forEach((name, i) => {
      if (originals[i].isIndirect()) dictAfter.put(name, originals[i]);
    });
  }

  /** Append operators to a page's content, isolated from what is already there. */
  function appendContent(d: MuPDF.PDFDocument, page: MuPDF.PDFPage, ops: string): MuPDF.PDFObject {
    const obj = page.getObject();
    const existing = obj.get("Contents");
    const contents = d.newArray();
    // Existing content is wrapped in q … Q so any graphics state it leaves
    // behind cannot affect what is added.
    contents.push(d.addStream("q\n", {}));
    if (existing.isArray()) for (let i = 0; i < existing.length; i++) contents.push(existing.get(i));
    else if (!existing.isNull()) contents.push(existing);
    const stream = d.addStream(`\nQ\n${ops}\n`, {});
    contents.push(stream);
    obj.put("Contents", contents);
    return stream;
  }

  /** Make the fonts the pieces use available to the page's content. */
  function registerFonts(d: MuPDF.PDFDocument, page: MuPDF.PDFPage, items: Item[]) {
    const obj = page.getObject();
    let res = obj.getInheritable("Resources");
    if (!res.isDictionary()) {
      res = d.newDictionary();
      obj.put("Resources", res);
    }
    let fonts = res.get("Font");
    if (!fonts.isDictionary()) {
      fonts = d.newDictionary();
      res.put("Font", fonts);
    }
    for (const { face } of items) fonts.put(face.key, face.ref);
  }

  const squash = (text: string) => text.replace(/\s+/g, "");

  /** Whether the page now reads `expected` along the line's baseline. */
  function readsBack(page: MuPDF.PDFPage, line: PageLine, expected: string, now = readLines(page)): boolean {
    const normal: Point = [-line.dir[1], line.dir[0]];
    const baseline = dot(line.origin, normal);
    const along = now
      .filter((l) => dot(l.dir, line.dir) > 0.999 && Math.abs(dot(l.origin, normal) - baseline) < 2)
      .sort((x, y) => x.box.a0 - y.box.a0);
    return squash(along.map((l) => l.text).join("")).includes(squash(expected));
  }

  /** Tidy new text: no line breaks, no doubled or outer spaces. */
  function clean(parts: TextPart[]): TextPart[] {
    const cleaned: TextPart[] = [];
    for (const part of parts) {
      let text = part.text.replace(/\s+/g, " ");
      const previous = cleaned[cleaned.length - 1];
      if (!previous || previous.text.endsWith(" ")) text = text.trimStart();
      if (text) cleaned.push(part.format ? { text, run: part.run, format: part.format } : { text, run: part.run });
    }
    const tail = cleaned[cleaned.length - 1];
    if (tail) tail.text = tail.text.trimEnd();
    return cleaned.filter((p) => p.text);
  }

  const close = (a: number, b: number) => Math.abs(a - b) < 0.5;
  const matches = (found: TextLine, asked: TextLine) =>
    found.text === asked.text && found.bounds.every((v, i) => close(v, asked.bounds[i]));

  /**
   * Remove the given lines from the page, checking that they went and that
   * nothing else did. Returns the page's remaining lines.
   */
  function removeLines(page: MuPDF.PDFPage, before: PageLine[], targets: PageLine[]): PageLine[] {
    const bands = targets.map(band);
    removeText(page, bands.map((b) => b.quad));
    const after = readLines(page);
    if (after.some((l) => l.centers.some((c) => bands.some((b) => b.contains(c))))) {
      throw new Error("You cannot change this text, because of the way that the page draws it.");
    }
    const others = before.filter((l) => !targets.includes(l)).map((l) => l.text);
    if (others.length !== after.length || others.some((t, i) => t !== after[i].text)) {
      throw new Error("The program cannot change this text without damage to other text on the page.");
    }
    return after;
  }

  /**
   * Replace a line of the page's text. Must run inside an undo step: any
   * error leaves the page half-changed for the caller to roll back.
   */
  function replaceLine(d: MuPDF.PDFDocument, page: MuPDF.PDFPage, line: TextLine, parts: TextPart[]) {
    const before = readLines(page);
    const current = before.find((l) => matches(l, line));
    if (!current) throw new Error("That text changed. Try again.");
    const cleaned = clean(parts);
    const replacement = cleaned.map((p) => p.text).join("");

    // Fonts are looked up first: removing text rewrites the page's resources.
    const entries = pageFontEntries(page);
    const originals = current.runs.map((run) => originalFace(d, entries, run));
    removeLines(page, before, [current]);
    if (!replacement) return;

    const target = current.justified ? current.extent : null;
    let items = resolve(d, current.runs, cleaned, originals);
    registerFonts(d, page, items);
    const stream = appendContent(d, page, operators(page, current.dir, current.origin, items, target));
    if (!readsBack(page, current, replacement) && originals.some(Boolean)) {
      // The document's font did not behave as probed; use standard fonts.
      items = resolve(d, current.runs, cleaned, originals.map(() => null));
      registerFonts(d, page, items);
      stream.writeStream(`\nQ\n${operators(page, current.dir, current.origin, items, target)}\n`);
    }
  }

  /**
   * Replace a paragraph, wrapping the new text to the paragraph's width at
   * its own line spacing. Like replaceLine, must run inside an undo step.
   */
  function replaceParagraph(d: MuPDF.PDFDocument, page: MuPDF.PDFPage, paragraph: TextParagraph, parts: TextPart[]) {
    const before = readLines(page);
    const current = buildParagraphs(before).find((p) => matches(p, paragraph));
    if (!current) throw new Error("That text changed. Try again.");
    const cleaned = clean(parts);

    const entries = pageFontEntries(page);
    const originals = current.runs.map((run) => originalFace(d, entries, run));
    const items = resolve(d, current.runs, cleaned, originals);
    const width = current.right - current.left;
    const lines = wrap(items, (i) => (i === 0 ? width - current.indent : width));

    const { dir } = current;
    const normal = normalOf(dir);
    const first = current.lines[0];
    const last = current.lines[current.lines.length - 1];
    // With every part at one new size the paragraph is set at that size: its
    // top stays where it is and its lines keep their spacing in proportion.
    const sizes = cleaned.map((p) => p.format?.size);
    const size = sizes[0];
    const scale = size !== undefined && size > 0 && sizes.every((s) => s === size) ? size / first.runs[0].style.size : 1;
    const pitch = current.pitch * scale;
    const baseline = scale === 1 ? dot(first.origin, normal) : first.box.p0 + (dot(first.origin, normal) - first.box.p0) * scale;
    const after = removeLines(page, before, current.lines);

    // Extra lines need empty space below the paragraph, on the page.
    const extra = lines.length - current.lines.length;
    const bottom = baseline + (lines.length - 1) * pitch + (last.box.p1 - dot(last.origin, normal)) * scale;
    if (extra > 0 || (scale !== 1 && bottom > last.box.p1 + 0.5)) {
      const top = last.box.p1;
      const taken = after.some((l) =>
        l.centers.some((c) => {
          const a = dot(c, dir);
          const p = dot(c, normal);
          return a > current.left && a < current.right && p > top && p < bottom;
        }),
      );
      const at = (a: number, p: number): Point => [a * dir[0] + p * normal[0], a * dir[1] + p * normal[1]];
      const [x0, y0, x1, y1] = page.getBounds();
      const offPage = [at(current.left, bottom), at(current.right, bottom)].some(
        ([x, y]) => x < x0 || x > x1 || y < y0 || y > y1,
      );
      if ((taken || offPage) && extra <= 0) {
        throw new Error("At this size, there is not sufficient space below the paragraph for the text.");
      }
      if (taken || offPage) {
        throw new Error(
          `The new text is ${extra} line${extra > 1 ? "s" : ""} longer than the paragraph. There is no space below the paragraph.`,
        );
      }
    }
    if (!lines.length) return;

    registerFonts(d, page, items);
    const { left, indent, align, justified } = current;
    appendContent(d, page, layout(page, lines, { dir, left, width, indent, baseline, pitch, align, justified }));
  }

  /** How far a standard font's line box reaches above the baseline, per point of size. */
  const ascents = new Map<string, number>();
  function ascentOf(d: MuPDF.PDFDocument, name: string): number {
    let ascent = ascents.get(name);
    if (ascent !== undefined) return ascent;
    ascent = 0.8;
    const face = standardFace(d, name);
    const glyph = face.glyph("H");
    const built = source?.refs.get(name);
    if (glyph && source && built) {
      // Measured the way lines are read, so that a text box read back from
      // the page has its top where it was asked for.
      const scratch = source.doc;
      const fonts = scratch.newDictionary();
      fonts.put("F", built);
      const res = scratch.newDictionary();
      res.put("Font", fonts);
      const code = glyph.code.toString(16).padStart(4, "0");
      scratch.insertPage(-1, scratch.addPage([0, 0, 400, 400], 0, res, `BT /F 100 Tf 1 0 0 1 100 200 Tm <${code}> Tj ET`));
      const at = scratch.countPages() - 1;
      const probe = scratch.loadPage(at);
      try {
        const [line] = readLines(probe);
        if (line) ascent = (line.origin[1] - line.box.p0) / 100;
      } finally {
        probe.destroy();
        scratch.deletePage(at);
      }
    }
    ascents.set(name, ascent);
    return ascent;
  }

  /**
   * Draw new text on top of the page's content, in standard fonts. `box.at`
   * is the top-left of the first line as the page is shown. Must run inside
   * an undo step.
   */
  function addText(d: MuPDF.PDFDocument, page: MuPDF.PDFPage, box: TextBox, text: string, style: TextStyle) {
    if (!(style.size > 0)) throw new Error("The text size must be larger than zero.");
    const align = box.align ?? "left";
    const boxWidth = box.width;
    if (boxWidth !== null && !(boxWidth > 0)) throw new Error("The width of a text box must be larger than zero.");
    if (boxWidth === null && align !== "left") throw new Error("You can center text or align it right only in a box with a width.");

    const all: Item[] = [];
    const missing = new Set<string>();
    const lines: Item[][] = [];
    for (const paragraph of text.replace(/\r\n?/g, "\n").replace(/\t/g, " ").split("\n")) {
      const items: Item[] = [];
      place(d, items, missing, paragraph, style, 0, null);
      all.push(...items);
      const wrapped = boxWidth === null ? [items] : wrapBreaking(items, () => boxWidth);
      lines.push(...(wrapped.length ? wrapped : [[]]));
    }
    if (missing.size) throw new Error(MISSING_GLYPHS + [...missing].join(""));
    if (!all.length) return;

    const widest = Math.max(...lines.map(widthOf));
    registerFonts(d, page, all);
    const ops = layout(page, lines, {
      dir: [1, 0],
      left: box.at[0],
      width: boxWidth ?? widest,
      indent: 0,
      baseline: box.at[1] + ascentOf(d, standardFontName(style)) * style.size,
      pitch: style.size * (box.leading !== undefined && box.leading > 0 ? box.leading : 1.2),
      align,
      justified: false,
    });
    appendContent(d, page, ops);
  }

  /**
   * Move a paragraph so that its top-left corner is at `box.at`, and/or wrap
   * it again to `box.width`, in the styles of its runs. The old lines go and
   * the new are drawn in this one call. Must run inside an undo step.
   */
  function setParagraphBox(
    d: MuPDF.PDFDocument,
    page: MuPDF.PDFPage,
    paragraph: TextParagraph,
    box: { at?: Point; width?: number },
  ) {
    const before = readLines(page);
    const current = buildParagraphs(before).find((p) => matches(p, paragraph));
    if (!current) throw new Error("That text changed. Try again.");
    if (box.width !== undefined && !(box.width > 0)) throw new Error("The width of a text box must be larger than zero.");

    const entries = pageFontEntries(page);
    const originals = current.runs.map((run) => originalFace(d, entries, run));

    const { dir, indent, align, pitch } = current;
    const normal = normalOf(dir);
    const first = current.lines[0];
    // The corner that is moved is the first corner of the paragraph's quad.
    const corner = Math.min(current.left, first.box.a0);
    const shift = box.at ? [dot(box.at, dir) - corner, dot(box.at, normal) - first.box.p0] : [0, 0];
    if (box.width === undefined) {
      // Only moved: every line stays as it is broken and spaced.
      const moved = current.lines.map((line) => {
        const faces = line.runs.map((run) => originalFace(d, entries, run));
        return { line, items: resolve(d, line.runs, line.runs.map((run, i) => ({ text: run.text, run: i })), faces) };
      });
      removeLines(page, before, current.lines);
      const by: Point = [shift[0] * dir[0] + shift[1] * normal[0], shift[0] * dir[1] + shift[1] * normal[1]];
      registerFonts(d, page, moved.flatMap((m) => m.items));
      const ops = moved.map(({ line, items: lineItems }) =>
        operators(page, line.dir, [line.origin[0] + by[0], line.origin[1] + by[1]], lineItems, line.justified ? line.extent : null),
      );
      appendContent(d, page, ops.join("\n"));
      return;
    }
    const left = current.left + shift[0];
    const width = box.width - (current.left - corner);
    if (!(width > 0)) throw new Error("The width of a text box must be larger than zero.");
    const items = resolve(d, current.runs, clean(current.runs.map((run, i) => ({ text: run.text, run: i }))), originals);
    const lines = wrapBreaking(items, (i) => (i === 0 ? width - indent : width));
    // Lines that were justified stay so when the paragraph is only moved.
    const justified = current.justified;

    removeLines(page, before, current.lines);
    if (!lines.length) return;
    registerFonts(d, page, items);
    const baseline = dot(first.origin, normal) + shift[1];
    appendContent(d, page, layout(page, lines, { dir, left, width, indent, baseline, pitch, align, justified }));
  }

  /** The page's number in the document. */
  function indexOfPage(d: MuPDF.PDFDocument, page: MuPDF.PDFPage): number {
    const wanted = page.getObject().asIndirect();
    const count = d.countPages();
    for (let i = 0; i < count; i++) if (d.findPage(i).asIndirect() === wanted) return i;
    throw new Error("The page is not in the document.");
  }

  const unbroken = (text: string) => squash(text.replace(/\u{ad}/gu, ""));

  /** The characters of a line that a search hit's quad covers. */
  function locate(lines: PageLine[], quad: Quad, match: string) {
    const wanted = unbroken(match);
    for (const line of lines) {
      const normal = normalOf(line.dir);
      const corners: Point[] = [0, 2, 4, 6].map((i) => [quad[i], quad[i + 1]]);
      const as = corners.map((c) => dot(c, line.dir));
      const ps = corners.map((c) => dot(c, normal));
      const [a0, a1, p0, p1] = [Math.min(...as), Math.max(...as), Math.min(...ps), Math.max(...ps)];
      let first = -1;
      let last = -1;
      line.centers.forEach((c, i) => {
        const a = dot(c, line.dir);
        const p = dot(c, normal);
        if (a < a0 || a > a1 || p < p0 || p > p1) return;
        if (first < 0) first = i;
        last = i;
      });
      if (first < 0) continue;
      const chars = [...line.text];
      if (chars.length !== line.centers.length) continue;
      if (unbroken(chars.slice(first, last + 1).join("")) !== wanted) continue;
      return { line, first, last, chars };
    }
    return null;
  }

  /**
   * Replace the places a page's text has `query`, each within its line and
   * in the style of the run it starts in. The places are the hits searchPages
   * gives for the page, in its order: `pick.only` takes the one with that
   * index (from 0) and `pick.limit` the first so many. A place that cannot be
   * replaced is listed with the reason and left as it is. Each line is
   * rewritten once, as replaceLine would. Must run inside an undo step: an
   * error once the page's text has been removed leaves it half-changed.
   * `index` is the page's number, for a caller that knows it.
   */
  function replaceInPage(
    d: MuPDF.PDFDocument,
    page: MuPDF.PDFPage,
    query: string,
    replacement: string,
    options: SearchOptions,
    pick: { only?: number; limit?: number } = {},
    index = indexOfPage(d, page),
  ): PageReplaceResult {
    const result: PageReplaceResult = { replaced: 0, skipped: [] };
    const found = searchPages(d, query, options, index, 1)[0]?.hits ?? [];
    const hits = pick.only === undefined ? found : found.slice(pick.only, pick.only + 1);
    const limit = pick.limit ?? Infinity;
    if (!hits.length || !(limit > 0)) return result;

    const before = readLines(page);
    const entries = pageFontEntries(page);
    const perLine = new Map<PageLine, { first: number; last: number; match: string }[]>();
    const facesOf = new Map<PageLine, (Face | null)[]>();
    const cannot = (error: unknown): string => {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.startsWith(MISSING_GLYPHS)) throw error;
      return `No available font has these characters: ${message.slice(MISSING_GLYPHS.length)}`;
    };
    let taken = 0;
    for (const hit of hits) {
      if (taken >= limit) break;
      if (hit.quads.length !== 1) {
        result.skipped.push({ match: hit.match, reason: "The match continues on the next line." });
        continue;
      }
      const place_ = locate(before, hit.quads[0], hit.match);
      if (!place_) {
        result.skipped.push({ match: hit.match, reason: "The match is in text that you cannot change." });
        continue;
      }
      const { line, first, last, chars } = place_;
      let originals = facesOf.get(line);
      if (!originals) facesOf.set(line, (originals = line.runs.map((run) => originalFace(d, entries, run))));
      const run = runAt(line, chars, first);
      try {
        resolve(d, line.runs, [{ text: replacement, run }], originals);
      } catch (error) {
        result.skipped.push({ match: hit.match, reason: cannot(error) });
        continue;
      }
      const list = perLine.get(line) ?? [];
      list.push({ first, last, match: hit.match });
      perLine.set(line, list);
      taken++;
    }

    // Everything is worked out before anything is removed.
    const jobs: { line: PageLine; cleaned: TextPart[]; items: Item[]; originals: (Face | null)[] }[] = [];
    for (const [line, places] of perLine) {
      const chars = [...line.text];
      const parts: TextPart[] = [];
      const add = (text: string, run: number) => {
        const tail = parts[parts.length - 1];
        if (tail && tail.run === run) tail.text += text;
        else if (text) parts.push({ text, run });
      };
      let at = 0;
      for (const { first, last } of places) {
        for (; at < first; at++) add(chars[at], runAt(line, chars, at));
        add(replacement, runAt(line, chars, first));
        at = Math.max(at, last + 1);
      }
      for (; at < chars.length; at++) add(chars[at], runAt(line, chars, at));
      const cleaned = clean(parts);
      const originals = facesOf.get(line)!;
      try {
        jobs.push({ line, cleaned, items: resolve(d, line.runs, cleaned, originals), originals });
      } catch (error) {
        // The rest of the line cannot be drawn again.
        const reason = cannot(error);
        for (const { match } of places) result.skipped.push({ match, reason });
      }
    }
    if (!jobs.length) return result;

    removeLines(page, before, jobs.map((job) => job.line));
    const draw = () =>
      jobs
        .filter((job) => job.items.length)
        .map(({ line, items }) => operators(page, line.dir, line.origin, items, line.justified ? line.extent : null))
        .join("\n");
    for (const job of jobs) {
      registerFonts(d, page, job.items);
      result.replaced += perLine.get(job.line)!.length;
    }
    const ops = draw();
    if (!ops) return result;
    const stream = appendContent(d, page, ops);
    const now = readLines(page);
    let again = false;
    for (const job of jobs) {
      const text = job.cleaned.map((p) => p.text).join("");
      if (!job.items.length || !job.originals.some(Boolean) || readsBack(page, job.line, text, now)) continue;
      // The document's font did not behave as probed; use standard fonts.
      job.items = resolve(d, job.line.runs, job.cleaned, job.originals.map(() => null));
      registerFonts(d, page, job.items);
      again = true;
    }
    if (again) stream.writeStream(`\nQ\n${draw()}\n`);
    return result;
  }

  /** Which of a line's runs a character (counted in code points) is in. */
  function runAt(line: PageLine, chars: string[], at: number): number {
    let units = 0;
    for (let i = 0; i < at; i++) units += chars[i].length;
    let end = 0;
    for (let r = 0; r < line.runs.length; r++) {
      end += line.runs[r].text.length;
      if (units < end) return r;
    }
    return line.runs.length - 1;
  }

  return {
    readLines,
    addText,
    setParagraphBox,
    replaceInPage,
    readParagraphs,
    toPublic,
    paragraphToPublic,
    replaceLine,
    replaceParagraph,
    reset,
    addFallbackFont,
    takeSubsetFlag,
  };
}
