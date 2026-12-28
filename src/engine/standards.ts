/// Checking a document against the archival (PDF/A) and printing (PDF/X)
/// standards, and converting it to one.
///
/// The check covers what most often stands in the way: fonts that are not in
/// the file, color with no stated meaning, transparency, scripts, attachments,
/// comments that would not print, and whether the file says which standard it
/// meets. It is not a full validator (ISO 19005 and ISO 15930 run to hundreds
/// of clauses), and says so to the user.
///
/// Converting puts right what can be put right, and writes the file's claim:
/// the XMP packet, the output intent, and for PDF/X the entries in /Info.
import type * as MuPDF from "mupdf";
import type { Standard, StandardOptions, StandardProblem, StandardReport, StandardResult } from "./convert-types";
import * as sanitize from "./sanitize";
import { readContent, tokens } from "./stamping";
import { crc32 } from "./zip";

let mupdf: typeof MuPDF;
export function useMupdf(module: typeof MuPDF): void {
  mupdf = module;
}

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;

const nameOf = (value: Obj) => (value.isName() ? value.asName() : "");
const numberOf = (value: Obj, otherwise = 0) => (value.isNumber() ? value.asNumber() : otherwise);
const isA = (standard: Standard) => standard.startsWith("PDF/A");
/** The standards built on PDF 1.4: no transparency, no layers, no packed objects, no JPEG 2000. */
const isOld = (standard: Standard) => standard === "PDF/A-1b" || !isA(standard);

/**
 * Every object the document uses, by number: all that can be reached from
 * the file's root. What is left lying in a file unused is not part of the
 * document, and is gone when it is saved anew.
 */
// As in optimize.ts, no reference is followed with resolve(): MuPDF then loses a picture's data when the file is saved.
function* objects(doc: Doc): Generator<[number, Obj]> {
  const seen = new Set<number>();
  const todo: Obj[] = [doc.getTrailer()];
  while (todo.length) {
    const next = todo.pop()!;
    if (next.isIndirect()) {
      const num = next.asIndirect();
      if (seen.has(num)) continue;
      seen.add(num);
      if (next.isNull()) continue;
      yield [num, next];
    }
    if (next.isDictionary() || next.isArray()) next.forEach((child: Obj) => void ((child.isIndirect() || child.isDictionary() || child.isArray()) && todo.push(child)));
  }
}
const items = (value: Obj): Obj[] => (value.isArray() ? Array.from({ length: value.length }, (_, k) => value.get(k)) : value.isNull() ? [] : [value]);

// ---- sRGB ----------------------------------------------------------------------

/** An ICC profile (version 2) that says what sRGB is: its primaries, white, and curve. */
export function srgbProfile(): Uint8Array {
  const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  const u16 = (v: number) => [(v >> 8) & 255, v & 255];
  const text = (s: string) => [...s].map((c) => c.charCodeAt(0));
  const fixed = (v: number) => u32(Math.round(v * 65536) >>> 0);
  const xyz = (x: number, y: number, z: number) => [...text("XYZ "), ...u32(0), ...fixed(x), ...fixed(y), ...fixed(z)];
  const name = "sRGB IEC61966-2.1";
  const description = [...text("desc"), ...u32(0), ...u32(name.length + 1), ...text(name), 0, ...u32(0), ...u32(0), ...u16(0), 0, ...Array(67).fill(0)];
  const curve = [...text("curv"), ...u32(0), ...u32(1024)];
  for (let i = 0; i < 1024; i++) {
    const v = i / 1023;
    curve.push(...u16(Math.round((v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) * 65535)));
  }
  const tags: [string, number[]][] = [
    ["desc", description],
    ["cprt", [...text("text"), ...u32(0), ...text("No copyright, use freely"), 0]],
    ["wtpt", xyz(0.9642, 1, 0.8249)],
    // The primaries as they are under the profile's own white (D50).
    ["rXYZ", xyz(0.4361, 0.2225, 0.0139)],
    ["gXYZ", xyz(0.3851, 0.7169, 0.0971)],
    ["bXYZ", xyz(0.1431, 0.0606, 0.7141)],
    ["rTRC", curve],
  ];
  const pad = (bytes: number[]) => [...bytes, ...Array((4 - (bytes.length % 4)) % 4).fill(0)];
  // The three curves are one and the same piece of the file.
  const names = [...tags.map(([tag]) => tag), "gTRC", "bTRC"];
  let offset = 128 + 4 + names.length * 12;
  const table: number[] = [];
  const body: number[] = [];
  const placed = new Map<string, [number, number]>();
  for (const [tag, data] of tags) {
    placed.set(tag, [offset, data.length]);
    body.push(...pad(data));
    offset += pad(data).length;
  }
  for (const tag of names) table.push(...text(tag), ...u32(placed.get(tag.endsWith("TRC") ? "rTRC" : tag)![0]), ...u32(placed.get(tag.endsWith("TRC") ? "rTRC" : tag)![1]));
  const header = [
    ...u32(offset), ...u32(0), ...u32(0x02100000), ...text("mntrRGB XYZ "),
    ...u16(2026), ...u16(1), ...u16(1), ...u16(0), ...u16(0), ...u16(0),
    ...text("acsp"), ...u32(0), ...u32(0), ...u32(0), ...u32(0), ...u32(0), ...u32(0), ...u32(0),
    ...fixed(0.9642), ...fixed(1), ...fixed(0.8249), ...u32(0), ...Array(44).fill(0),
  ];
  return Uint8Array.from([...header, ...u32(names.length), ...table, ...body]);
}

/** The printing conditions PDF/X can name without carrying their profile: those on the ICC's register. */
const CONDITIONS: Record<NonNullable<StandardOptions["intent"]>, { id: string; info: string }> = {
  FOGRA39: { id: "FOGRA39", info: "Coated FOGRA39 (ISO 12647-2:2004)" },
  GRACoL2006: { id: "CGATS TR 006", info: "GRACoL2006 Coated1 (ISO 12647-2:2004)" },
  SWOP2006: { id: "CGATS TR 003", info: "SWOP2006 Coated3 (ISO 12647-2:2004)" },
  JapanColor2001: { id: "JC200103", info: "Japan Color 2001 Coated" },
};

// ---- What the file says it is ----------------------------------------------------

function xmpOf(doc: Doc): string {
  const metadata = doc.getTrailer().get("Root", "Metadata");
  if (!metadata.isStream()) return "";
  try {
    return new TextDecoder().decode(metadata.readStream().asUint8Array());
  } catch {
    return "";
  }
}

/** A property of the XMP packet, written either as an element or as an attribute. */
const xmpValue = (xmp: string, name: string) => new RegExp(`${name}\\s*=\\s*["']([^"']*)["']|<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(xmp)?.slice(1).find((v) => v !== undefined) ?? "";

function claimed(doc: Doc): Standard | null {
  const xmp = xmpOf(doc);
  const a = `PDF/A-${xmpValue(xmp, "pdfaid:part")}${xmpValue(xmp, "pdfaid:conformance").toLowerCase()}`;
  if ((["PDF/A-1b", "PDF/A-2b", "PDF/A-2u", "PDF/A-3b"] as string[]).includes(a)) return a as Standard;
  const info = doc.getTrailer().get("Info", "GTS_PDFXVersion");
  const x = info.isString() ? info.asString() : xmpValue(xmp, "pdfxid:GTS_PDFXVersion");
  if (x.startsWith("PDF/X-1")) return "PDF/X-1a";
  if (x.startsWith("PDF/X-3")) return "PDF/X-3";
  return null;
}

/** The output intent of the kind the standard asks for, if the document has one. */
function intentOf(doc: Doc, standard: Standard): Obj | null {
  const wanted = isA(standard) ? "GTS_PDFA1" : "GTS_PDFX";
  return items(doc.getTrailer().get("Root", "OutputIntents")).find((intent) => nameOf(intent.get("S")) === wanted) ?? null;
}

// ---- Looking -----------------------------------------------------------------------

interface Found extends StandardProblem {
  /** Puts it right. Absent when nothing can. */
  fix?: (doc: Doc) => void;
}

/** Which kinds of color a color space stands for. */
function spaceKinds(space: Obj, into: Set<string>, depth = 0): void {
  if (depth > 6 || space.isNull()) return;
  const name = space.isArray() ? nameOf(space.get(0)) : nameOf(space);
  if (name === "DeviceGray" || name === "G") into.add("gray");
  else if (name === "DeviceRGB" || name === "RGB") into.add("rgb");
  else if (name === "DeviceCMYK" || name === "CMYK") into.add("cmyk");
  else if (name === "ICCBased" || name === "CalRGB" || name === "CalGray" || name === "Lab") into.add("managed");
  else if ((name === "Indexed" || name === "Pattern") && space.isArray()) spaceKinds(space.get(1), into, depth + 1);
  // A spot color falls back on its alternate where the ink is not to be had.
  else if ((name === "Separation" || name === "DeviceN") && space.isArray()) spaceKinds(space.get(2), into, depth + 1);
}

/** The kinds of color the document's drawing uses. */
function colorsUsed(doc: Doc): Set<string> {
  const used = new Set<string>();
  const streams: Obj[] = [];
  for (const [, object] of objects(doc)) {
    const resolved = object;
    if (!resolved.isDictionary()) continue;
    const [type, subtype] = [nameOf(resolved.get("Type")), nameOf(resolved.get("Subtype"))];
    if (type === "Page") streams.push(...items(resolved.get("Contents")).filter((s) => s.isStream()));
    else if (object.isStream() && (subtype === "Form" || numberOf(resolved.get("PatternType")) === 1)) streams.push(object);
    else if (subtype === "Type3" && resolved.get("CharProcs").isDictionary()) resolved.get("CharProcs").forEach((proc: Obj) => void (proc.isStream() && streams.push(proc)));
    // Pictures, shadings and transparency groups say their space themselves; so do the spaces a page names for its drawing.
    const isMask = resolved.get("ImageMask").isBoolean() && resolved.get("ImageMask").asBoolean();
    if (!isMask && !resolved.get("ColorSpace").isNull()) {
      const space = resolved.get("ColorSpace");
      // Among a page's resources this is a list of spaces by name, not a space.
      if (space.isDictionary() && !space.isStream()) space.forEach((value: Obj) => spaceKinds(value, used));
      else spaceKinds(space, used);
    }
    if (resolved.get("CS").isName() || resolved.get("CS").isArray()) spaceKinds(resolved.get("CS"), used);
  }
  const seen = new Set<number>();
  for (const stream of streams) {
    if (stream.isIndirect()) {
      if (seen.has(stream.asIndirect())) continue;
      seen.add(stream.asIndirect());
    }
    let last = "";
    try {
      for (const { text } of tokens(readContent(stream))) {
        if (text === "g" || text === "G") used.add("gray");
        else if (text === "rg" || text === "RG") used.add("rgb");
        else if (text === "k" || text === "K") used.add("cmyk");
        else if ((text === "cs" || text === "CS") && last.startsWith("/")) spaceKinds(doc.newName(last.slice(1)), used);
        last = text;
      }
    } catch {
      // Content that cannot be read says nothing about its colors.
    }
  }
  return used;
}

const FORBIDDEN_ACTIONS = ["Launch", "Sound", "Movie", "ResetForm", "ImportData", "JavaScript", "Hide", "SetOCGState", "Rendition", "Trans", "GoTo3DView"];

const boxOf = (page: Obj, name: string): number[] | null => {
  const value = page.getInheritable(name);
  return value.isArray() && value.length >= 4 ? [0, 1, 2, 3].map((k) => numberOf(value.get(k))) : null;
};

/** All that stands between the document and the standard. */
/**
 * Every attached file's description, wherever it is held: in the document's
 * list of attachments, on a comment that carries a file, or on its own. One
 * written inside what holds it is given a number of its own when `own` is set,
 * so that it can be pointed to.
 */
function fileSpecs(doc: Doc, own = false): Obj[] {
  const isSpec = (o: Obj) => o.isDictionary() && o.get("EF").isDictionary();
  const specs = new Map<number, Obj>();
  const loose: Obj[] = [];
  const take = (holder: Obj, key: string | number) => {
    let spec = holder.get(key as never) as Obj;
    if (!isSpec(spec)) return;
    if (!spec.isIndirect()) {
      if (!own) return void loose.push(spec);
      spec = doc.addObject(spec);
      holder.put(key as never, spec);
    }
    specs.set(spec.asIndirect(), spec);
  };
  const holders: Obj[] = [];
  for (const [num, object] of objects(doc)) {
    if (isSpec(object)) specs.set(num, object);
    else if (object.isDictionary() || object.isArray()) holders.push(object);
  }
  // Looked at after the walk: giving a description its own number changes what is being walked.
  for (const holder of holders) {
    if (holder.isDictionary()) {
      take(holder, "FS");
      const names = holder.get("Names");
      if (names.isArray()) for (let k = 1; k < names.length; k += 2) take(names, k);
    } else for (let k = 0; k < holder.length; k++) if (holder.get(k).isDictionary() && !holder.get(k).isIndirect()) take(holder, k);
  }
  return [...specs.values(), ...loose];
}

/** The numbers of the attached files the document says belong to it as a whole. */
const associated = (doc: Doc): Set<number> => new Set(items(doc.getTrailer().get("Root", "AF")).filter((o) => o.isIndirect()).map((o) => o.asIndirect()));

export function look(doc: Doc, standard: Standard, options: Partial<StandardOptions> = {}): Found[] {
  const found: Found[] = [];
  const add = (rule: string, message: string, count: number, rest: Partial<Found> = {}) => void (count > 0 && found.push({ rule, message, count, fixable: !!rest.fix, ...rest }));
  const a = isA(standard);
  const old = isOld(standard);
  const trailer = doc.getTrailer();
  const root = trailer.get("Root");

  if (!trailer.get("Encrypt").isNull()) add("encrypted", "The file is protected with a password or restrictions", 1, { fix: () => {}, loss: "The password and the restrictions are taken off" });

  // Which pages use which fonts, as far as their own lists of fonts tell.
  const pageCount = doc.countPages();
  const fontPages = new Map<number, number[]>();
  const pages: Obj[] = [];
  for (let i = 0; i < pageCount; i++) {
    const page = doc.findPage(i);
    pages.push(page);
    const resources = page.getInheritable("Resources");
    const fonts = resources.isDictionary() ? resources.get("Font") : resources;
    if (fonts.isDictionary()) fonts.forEach((font: Obj) => void (font.isIndirect() && fontPages.set(font.asIndirect(), [...(fontPages.get(font.asIndirect()) ?? []), i])));
  }
  const somePages = (list: number[]) => [...new Set(list)].sort((x, y) => x - y).slice(0, 10);

  const notEmbedded: { num: number; font: Obj; name: string }[] = [];
  const noUnicode: number[] = [];
  /** Lists of what a font holds, which have to be exact where they are given. */
  const lists: { descriptor: Obj; key: string }[] = [];
  const unlisted: number[] = [];
  const unmapped: Obj[] = [];
  let transparent = 0;
  let groups: Obj[] = [];
  const softMasked: Obj[] = [];
  const lzw: Obj[] = [];
  let jpx = 0;
  const interpolated: Obj[] = [];
  const alternates: Obj[] = [];
  const transfers: Obj[] = [];
  let postscript = 0;
  let attachments = 0;
  let badActions = 0;
  for (const [num, object] of objects(doc)) {
    const resolved = object;
    if (!resolved.isDictionary()) continue;
    const [type, subtype] = [nameOf(resolved.get("Type")), nameOf(resolved.get("Subtype"))];
    if (type === "Font" && subtype !== "Type3" && subtype !== "Type0" && !subtype.startsWith("CIDFont")) {
      if (!["FontFile", "FontFile2", "FontFile3"].some((key) => resolved.get("FontDescriptor", key).isStream())) notEmbedded.push({ num, font: object, name: nameOf(resolved.get("BaseFont")) });
      else if (standard === "PDF/A-2u" && resolved.get("ToUnicode").isNull() && (numberOf(resolved.get("FontDescriptor", "Flags")) & 4) !== 0) noUnicode.push(num);
    } else if (type === "Font" && subtype === "Type0") {
      const ordering = resolved.get("DescendantFonts", 0, "CIDSystemInfo", "Ordering");
      if (!["FontFile", "FontFile2", "FontFile3"].some((key) => resolved.get("DescendantFonts", 0, "FontDescriptor", key).isStream())) notEmbedded.push({ num, font: object, name: nameOf(resolved.get("BaseFont")) });
      else if (standard === "PDF/A-2u" && resolved.get("ToUnicode").isNull() && ordering.isString() && ordering.asString() === "Identity") noUnicode.push(num);
    }
    if (type === "FontDescriptor") {
      for (const key of ["CharSet", "CIDSet"]) if (!resolved.get(key).isNull()) lists.push({ descriptor: resolved, key });
    }
    if (type === "Font" && /^[A-Z]{6}\+/.test(nameOf(resolved.get("BaseFont")))) {
      // A font with only some of its letters has to list them, in the first PDF/A.
      const descriptor = resolved.get("FontDescriptor");
      if ((subtype === "Type1" || subtype === "MMType1") && descriptor.isDictionary() && !descriptor.get("CharSet").isString()) unlisted.push(num);
      if (subtype.startsWith("CIDFont") && descriptor.isDictionary() && !descriptor.get("CIDSet").isStream()) unlisted.push(num);
    }
    if (type === "Font" && subtype === "CIDFontType2" && resolved.get("CIDToGIDMap").isNull() && resolved.get("FontDescriptor", "FontFile2").isStream()) unmapped.push(resolved);
    if (type === "ExtGState" || (!type && (!resolved.get("CA").isNull() || !resolved.get("ca").isNull() || !resolved.get("BM").isNull()))) {
      const blend = resolved.get("BM");
      const blends = blend.isArray() ? items(blend).map(nameOf) : [nameOf(blend)];
      const soft = resolved.get("SMask");
      if (numberOf(resolved.get("CA"), 1) < 1 || numberOf(resolved.get("ca"), 1) < 1 || blends.some((b) => b && b !== "Normal" && b !== "Compatible") || soft.isDictionary()) transparent++;
      if (!resolved.get("TR").isNull() || (!resolved.get("TR2").isNull() && nameOf(resolved.get("TR2")) !== "Default")) transfers.push(resolved);
    }
    if (nameOf(resolved.get("Group", "S")) === "Transparency" && (type === "Page" || subtype === "Form")) groups.push(resolved);
    if (subtype === "Image" && object.isStream()) {
      if (resolved.get("SMask").isStream()) softMasked.push(resolved);
      if (resolved.get("Interpolate").isBoolean() && resolved.get("Interpolate").asBoolean()) interpolated.push(resolved);
      if (!resolved.get("Alternates").isNull() || !resolved.get("OPI").isNull()) alternates.push(resolved);
    }
    if (object.isStream()) {
      const filter = resolved.get("Filter");
      const filters = filter.isArray() ? items(filter).map(nameOf) : [nameOf(filter)];
      if (filters.includes("LZWDecode")) lzw.push(object);
      if (filters.includes("JPXDecode")) jpx++;
    }
    if (subtype === "PS" || (subtype === "Form" && (!resolved.get("Ref").isNull() || !resolved.get("PS").isNull()))) postscript++;
    if (type === "Filespec" && resolved.get("EF").isDictionary()) attachments++;
    if (FORBIDDEN_ACTIONS.includes(nameOf(resolved.get("S"))) && (type === "Action" || !resolved.get("JS").isNull() || !resolved.get("F").isNull() || nameOf(resolved.get("S")) === "JavaScript")) badActions++;
  }

  // Fonts.
  const standard14 = (name: string) => /^(Helvetica|Courier|Times-(Roman|Bold|Italic|BoldItalic))(-(Bold|Oblique|BoldOblique))?$/.test(name);
  const mendable = notEmbedded.filter(({ font, name }) => standard14(name) && nameOf(font.get("Encoding")) === "WinAnsiEncoding" && nameOf(font.get("Subtype")) === "Type1");
  const lost = notEmbedded.filter((f) => !mendable.includes(f));
  const namesOf = (list: typeof notEmbedded) => [...new Set(list.map((f) => f.name || "a font without a name"))].slice(0, 4).join(", ");
  if (mendable.length) {
    add("font-not-embedded", `Fonts are not in the file: ${namesOf(mendable)}`, mendable.length, {
      pages: somePages(mendable.flatMap((f) => fontPages.get(f.num) ?? [])),
      fix: (d) => {
        const latin = new TextDecoder("windows-1252");
        for (const { font, name } of mendable) {
          // The same shapes under the name every reader knows them by. MuPDF
          // puts its own copy of a standard font in a file only when the font
          // is added as one for any script; the font program is taken from that.
          const shapes = new mupdf.Font(name);
          const wide = d.addFont(shapes);
          const from = wide.get("DescendantFonts", 0, "FontDescriptor");
          const program = d.newDictionary();
          program.put("Subtype", d.newName("Type1C"));
          const descriptor = d.newDictionary();
          from.forEach((value: Obj, key: string | number) => descriptor.put(String(key), value));
          descriptor.put("FontFile3", d.addStream(from.get("FontFile3").readStream(), program));
          const widths = d.newArray();
          for (let code = 32; code < 256; code++) {
            const glyph = shapes.encodeCharacter(latin.decode(Uint8Array.of(code)).codePointAt(0)!);
            widths.push(Math.round(shapes.advanceGlyph(glyph) * 1000));
          }
          const dict = d.newDictionary();
          for (const [key, value] of Object.entries({ Type: "Font", Subtype: "Type1", BaseFont: name, Encoding: "WinAnsiEncoding" })) dict.put(key, d.newName(value));
          dict.put("FirstChar", 32);
          dict.put("LastChar", 255);
          dict.put("Widths", widths);
          dict.put("FontDescriptor", d.addObject(descriptor));
          font.writeObject(dict);
          // The wide font is left where it is: MuPDF hands the same one out again for the next font of this name. Nothing uses it, so it is not saved.
        }
      },
    });
  }
  if (lost.length) add("font-not-embedded", `Fonts are not in the file, and this app does not have them to put in: ${namesOf(lost)}`, lost.length, { pages: somePages(lost.flatMap((f) => fontPages.get(f.num) ?? [])) });
  if (noUnicode.length) add("font-no-unicode", "Text in some fonts cannot be told back into characters", noUnicode.length, { pages: somePages(noUnicode.flatMap((n) => fontPages.get(n) ?? [])) });

  if (a && !old) {
    // Later PDF/A does not ask for these lists, only that one that is there be exact; whether it is cannot be told here, so they go.
    add("font-lists", "Fonts carry lists of their letters that may not be exact", lists.length, { fix: () => lists.forEach(({ descriptor, key }) => descriptor.delete(key)) });
  } else if (a) {
    add("font-subset-unlisted", "Fonts that hold only some of their letters do not list which", unlisted.length, { pages: somePages(unlisted.flatMap((n) => fontPages.get(n) ?? [])) });
  }
  if (a) add("font-no-glyph-map", "Fonts do not say how their codes lead to their shapes", unmapped.length, { fix: (d) => unmapped.forEach((font) => font.put("CIDToGIDMap", d.newName("Identity"))) });

  // Transparency, where the standard is older than it.
  if (old) {
    const way = a ? "PDF/A-2b allows it" : "it has to be flattened in the program the document was made in";
    add("transparency", `Parts of the pages are see-through; ${way}`, transparent + softMasked.length);
    // A page that only says it may hold transparency, and holds none, just stops saying so.
    if (!transparent && !softMasked.length) add("transparency-group", "Pages are marked as holding see-through parts", groups.length, { fix: () => groups.forEach((g) => g.delete("Group")) });
    else groups = [];
    add("jpeg2000", "Pictures are stored as JPEG 2000, which the standard is older than", jpx);
    if (!root.get("OCProperties").isNull()) {
      add("layers", "The document has layers that can be switched on and off", 1, {
        fix: (d) => void sanitize.remove(d, ["hiddenLayers"]),
        loss: "Layers can no longer be switched; those switched off are removed",
      });
    }
  }

  // Color.
  const colors = colorsUsed(doc);
  const intent = intentOf(doc, standard);
  if (a) {
    const profile = intent?.get("DestOutputProfile");
    const covered = profile?.isStream() ? numberOf(profile.get("N")) : 3;
    if (covered === 3 && colors.has("cmyk")) add("device-cmyk", "Some colors are CMYK with nothing to say which CMYK; that needs a printing color profile, which this app does not include", 1);
    if (covered === 4 && colors.has("rgb")) add("device-rgb", "Some colors are RGB, and the file's color profile is for CMYK", 1);
    if (!intent || !profile?.isStream()) add("no-output-intent", "The file does not say what its colors mean", 1, { fix: () => {} });
  } else {
    if (standard === "PDF/X-1a" && (colors.has("rgb") || colors.has("managed"))) add("rgb-color", "Some colors are not CMYK, gray or spot inks; this app does not convert colors", 1);
    const condition = intent?.get("OutputConditionIdentifier");
    if (!intent || !condition?.isString() || !condition.asString()) add("no-output-intent", "The file does not say which printing condition it is made for", 1, { fix: () => {} });
  }

  // What must not be in the file at all.
  const scripts = !root.get("Names", "JavaScript").isNull() || !root.get("AA").isNull() || FORBIDDEN_ACTIONS.includes(nameOf(root.get("OpenAction", "S")));
  if (badActions || scripts) {
    add("scripts", "The file has scripts or actions that run by themselves", Math.max(1, badActions), {
      fix: (d) => void sanitize.remove(d, ["scripts"]),
      loss: "Scripts and the actions that run by themselves are removed",
    });
  }
  if (a && standard !== "PDF/A-3b" && (attachments || !root.get("Names", "EmbeddedFiles").isNull())) {
    add("attachments", "The file has other files attached to it", Math.max(1, attachments), { fix: (d) => void sanitize.remove(d, ["attachments"]), loss: "Attached files are removed" });
  }
  if (standard === "PDF/A-3b") {
    // Attachments are allowed, when each says what it is to the document.
    const known = associated(doc);
    const unsaid = fileSpecs(doc).filter((spec) => !spec.get("AFRelationship").isName() || !spec.isIndirect() || !known.has(spec.asIndirect()) || !spec.get("EF", "F", "Subtype").isName() || spec.get("UF").isNull());
    add("attachment-relationship", "Attached files do not say what they are to the document", unsaid.length, {
      fix: (d) => {
        for (const spec of fileSpecs(d, true)) {
          if (!spec.get("AFRelationship").isName()) spec.put("AFRelationship", d.newName("Unspecified"));
          if (spec.get("UF").isNull() && spec.get("F").isString()) spec.put("UF", d.newString(spec.get("F").asString()));
          const file = spec.get("EF", "F");
          if (file.isStream() && !file.get("Subtype").isName()) file.put("Subtype", d.newName("application/octet-stream"));
          if (associated(d).has(spec.asIndirect())) continue;
          const catalog = d.getTrailer().get("Root");
          if (!catalog.get("AF").isArray()) catalog.put("AF", d.newArray());
          catalog.get("AF").push(spec);
        }
      },
    });
  }
  if (a && !old) {
    // Layers may stay, with a name for each way of showing them and nothing that switches them by itself.
    const configs = [root.get("OCProperties", "D"), ...items(root.get("OCProperties", "Configs"))].filter((c) => c.isDictionary());
    const unnamed = configs.filter((c) => !c.get("Name").isString() || !c.get("Name").asString());
    add("layers-unnamed", "The layers' settings have no name", unnamed.length, { fix: (d) => unnamed.forEach((c, i) => c.put("Name", d.newString(i ? `Layers ${i + 1}` : "Layers"))) });
    const automatic = configs.filter((c) => !c.get("AS").isNull());
    add("layers-automatic", "Layers are switched by themselves for printing, zooming or exporting", automatic.length, {
      fix: () => automatic.forEach((c) => c.delete("AS")),
      loss: "Layers stay as they are set when the document is printed or zoomed",
    });
  }
  if (a) {
    const form = root.get("AcroForm");
    const asked = form.isDictionary() && form.get("NeedAppearances").isBoolean() && form.get("NeedAppearances").asBoolean();
    add("need-appearances", "The form asks its reader to draw the fields anew", asked ? 1 : 0, {
      // Fields that have no look of their own are drawn by the rule for those; the rest keep the look they have, and the file no longer asks.
      fix: (d) => void d.getTrailer().get("Root", "AcroForm").delete("NeedAppearances"),
    });
  }
  add("postscript", "The file has PostScript or refers to other files for part of its pages", postscript);
  add("lzw", "Some data is packed in a way the standard does not allow (LZW)", lzw.length, {
    fix: () => {
      for (const stream of lzw) stream.writeStream(stream.readStream());
    },
  });
  if (a) {
    add("image-interpolate", "Pictures ask to be smoothed when shown", interpolated.length, { fix: () => interpolated.forEach((image) => image.delete("Interpolate")) });
    add("transfer-function", "Colors are passed through a curve on their way to the page", transfers.length, {
      fix: () => {
        for (const state of transfers) {
          state.delete("TR");
          state.delete("TR2");
        }
      },
      loss: "The curves are taken off; colors drawn through them may come out a little different",
    });
  }
  add("image-alternates", "Pictures have other versions of themselves for screen or print", alternates.length, {
    fix: () => {
      for (const image of alternates) {
        image.delete("Alternates");
        image.delete("OPI");
      }
    },
  });

  // Comments and fields.
  const hidden: { page: number; annot: Obj }[] = [];
  const unprinted: Obj[] = [];
  const bare: number[] = [];
  const kinds: number[] = [];
  const onPage: number[] = [];
  pages.forEach((page, n) => {
    for (const annot of items(page.get("Annots"))) {
      const subtype = nameOf(annot.get("Subtype"));
      if (subtype === "Popup") continue;
      const flags = numberOf(annot.get("F"));
      if (a) {
        if (flags & (1 | 2 | 32)) hidden.push({ page: n, annot });
        else if (!(flags & 4)) unprinted.push(annot);
        const rect = annot.get("Rect");
        const empty = rect.isArray() && numberOf(rect.get(0)) === numberOf(rect.get(2)) && numberOf(rect.get(1)) === numberOf(rect.get(3));
        if (subtype !== "Link" && !empty && !annot.get("AP", "N").isStream() && !annot.get("AP", "N").isDictionary()) bare.push(n);
        const banned = standard === "PDF/A-1b" ? ["FileAttachment", "Sound", "Movie"] : ["3D", "Sound", "Screen", "Movie"];
        if (banned.includes(subtype) && !(subtype === "FileAttachment" && standard !== "PDF/A-1b")) kinds.push(n);
      } else if (subtype !== "TrapNet" && subtype !== "PrinterMark") {
        onPage.push(n);
      }
    }
  });
  add("annotation-not-printed", "Comments or fields are set not to print", unprinted.length, { fix: () => unprinted.forEach((annot) => annot.put("F", numberOf(annot.get("F")) | 4)) });
  add("annotation-hidden", "Comments or fields are hidden", hidden.length, {
    pages: somePages(hidden.map((h) => h.page)),
    fix: () => hidden.forEach(({ annot }) => annot.put("F", (numberOf(annot.get("F")) & ~(1 | 2 | 32)) | 4)),
    loss: "Hidden comments and fields become visible",
  });
  add("annotation-no-appearance", "Comments or fields do not say what they look like", bare.length, {
    pages: somePages(bare),
    // Their looks are drawn from what they say they are, as a reader would draw them.
    fix: (d) => {
      for (const n of new Set(bare)) {
        const page = d.loadPage(n);
        try {
          for (const item of [...page.getAnnotations(), ...page.getWidgets()]) {
            if (!item.getObject().get("AP", "N").isNull()) continue;
            // Setting anything, even to what it was, marks it as needing to be drawn.
            item.setFlags(item.getFlags());
            item.update();
          }
        } finally {
          page.destroy();
        }
      }
    },
  });
  add("annotation-kind", "The file has sound, video or 3D", kinds.length, { pages: somePages(kinds) });
  add("annotations-on-page", "Comments, links or fields lie on the printed page", onPage.length, {
    pages: somePages(onPage),
    fix: (d) => {
      d.bake(true, true);
      // Links are not drawn, so nothing is lost in dropping them.
      for (let i = 0; i < d.countPages(); i++) d.findPage(i).delete("Annots");
      d.getTrailer().get("Root").delete("AcroForm");
    },
    loss: "Comments and fields become part of the page and can no longer be changed; links are removed",
  });

  // Printing: what is the finished page.
  if (!a) {
    const untrimmed: number[] = [];
    pages.forEach((page, n) => void (!boxOf(page, "TrimBox") && !boxOf(page, "ArtBox") && untrimmed.push(n)));
    add("no-trim-box", "Pages do not say where they are to be cut", untrimmed.length, {
      pages: somePages(untrimmed),
      fix: (d) => {
        const bleed = Math.max(0, options.bleed ?? 0);
        for (const n of untrimmed) {
          const page = d.findPage(n);
          const outer = boxOf(page, "CropBox") ?? boxOf(page, "MediaBox") ?? [0, 0, 612, 792];
          const [x0, y0, x1, y1] = [Math.min(outer[0], outer[2]), Math.min(outer[1], outer[3]), Math.max(outer[0], outer[2]), Math.max(outer[1], outer[3])];
          // No room for the bleed asked for on a page too small for it.
          const inset = x1 - x0 > bleed * 2 + 1 && y1 - y0 > bleed * 2 + 1 ? bleed : 0;
          const box = (values: number[]) => {
            const array = d.newArray();
            values.forEach((v) => array.push(v));
            return array;
          };
          page.put("TrimBox", box([x0 + inset, y0 + inset, x1 - inset, y1 - inset]));
          if (inset) page.put("BleedBox", box([x0, y0, x1, y1]));
        }
      },
    });
    const title = trailer.get("Info", "Title");
    if (!title.isString() || !title.asString().trim()) add("no-title", "The document has no title", 1, { fix: () => {} });
    if (!["True", "False"].includes(nameOf(trailer.get("Info", "Trapped")))) add("trapped-unknown", "The file does not say whether it has been trapped for printing", 1, { fix: () => {} });
  }

  if (claimed(doc) !== standard) add("not-marked", `The file does not say it is ${standard}`, 1, { fix: () => {} });
  return found;
}

const plain = ({ rule, message, pages, count, fixable, loss }: Found): StandardProblem => ({ rule, message, count, fixable, ...(pages?.length ? { pages } : {}), ...(loss ? { loss } : {}) });

export function checkStandard(doc: Doc, standard: Standard): StandardReport {
  const problems = look(doc, standard).map(plain);
  return { standard, claimed: claimed(doc), conforms: problems.length === 0, problems };
}

// ---- Converting ------------------------------------------------------------------

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A date as /Info has it ("D:20261225093000+01'00'") as XMP wants it. */
function isoDate(pdf: string): string {
  const m = /^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(?:([Z+-])(\d{2})?'?(\d{2})?)?/.exec(pdf);
  if (!m) return "";
  const zone = !m[7] || m[7] === "Z" ? "Z" : `${m[7]}${m[8] ?? "00"}:${m[9] ?? "00"}`;
  return `${m[1]}-${m[2] ?? "01"}-${m[3] ?? "01"}T${m[4] ?? "00"}:${m[5] ?? "00"}:${m[6] ?? "00"}${zone}`;
}

function pdfDate(date: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `D:${date.getUTCFullYear()}${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}${two(date.getUTCHours())}${two(date.getUTCMinutes())}${two(date.getUTCSeconds())}Z`;
}

/** Write what the file says of itself: /Info, the XMP packet that must agree with it, the output intent, and the file's identifier. */
function mark(doc: Doc, standard: Standard, options: StandardOptions, now: Date) {
  const a = isA(standard);
  const trailer = doc.getTrailer();
  const root = trailer.get("Root");
  let info = trailer.get("Info");
  if (!info.isDictionary()) {
    info = doc.addObject(doc.newDictionary());
    // The trailer is asked for anew: adding the first object to a document gives it a new one.
    doc.getTrailer().put("Info", info);
  }
  const text = (key: string) => (info.get(key).isString() ? info.get(key).asString() : "");
  // An entry that says nothing is left out: the metadata has to say the same as these, and has no way to say nothing.
  for (const key of ["Title", "Author", "Subject", "Keywords", "Creator", "Producer"]) if (!info.get(key).isNull() && !text(key)) info.delete(key);
  if (!text("CreationDate")) info.put("CreationDate", doc.newString(pdfDate(now)));
  info.put("ModDate", doc.newString(pdfDate(now)));
  if (!text("Producer")) info.put("Producer", doc.newString("PDF Editor"));
  if (!a) {
    if (!text("Title").trim()) info.put("Title", doc.newString("Untitled"));
    if (!["True", "False"].includes(nameOf(info.get("Trapped")))) info.put("Trapped", doc.newName("False"));
    info.put("GTS_PDFXVersion", doc.newString(standard === "PDF/X-1a" ? "PDF/X-1a:2003" : "PDF/X-3:2003"));
  }

  const [part, level] = a ? [standard[6], standard[7].toUpperCase()] : ["", ""];
  const alt = (tag: string, value: string) => (value ? `<${tag}><rdf:Alt><rdf:li xml:lang="x-default">${escape(value)}</rdf:li></rdf:Alt></${tag}>` : "");
  const one = (tag: string, value: string) => (value ? `<${tag}>${escape(value)}</${tag}>` : "");
  const xmp =
    '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>\n<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/" ' +
    'xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" xmlns:pdfxid="http://www.npes.org/pdfx/ns/id/">' +
    (a ? `<pdfaid:part>${part}</pdfaid:part><pdfaid:conformance>${level}</pdfaid:conformance>` : one("pdfxid:GTS_PDFXVersion", text("GTS_PDFXVersion"))) +
    alt("dc:title", text("Title")) +
    (text("Author") ? `<dc:creator><rdf:Seq><rdf:li>${escape(text("Author"))}</rdf:li></rdf:Seq></dc:creator>` : "") +
    alt("dc:description", text("Subject")) +
    one("pdf:Keywords", text("Keywords")) +
    one("pdf:Producer", text("Producer")) +
    one("xmp:CreatorTool", text("Creator")) +
    one("xmp:CreateDate", isoDate(text("CreationDate"))) +
    one("xmp:ModifyDate", isoDate(text("ModDate"))) +
    `</rdf:Description></rdf:RDF></x:xmpmeta>\n${" ".repeat(100)}\n<?xpacket end="w"?>`;
  const about = doc.newDictionary();
  about.put("Type", doc.newName("Metadata"));
  about.put("Subtype", doc.newName("XML"));
  root.put("Metadata", doc.addStream(new TextEncoder().encode(xmp), about));

  const present = intentOf(doc, standard);
  if (!present || present.get(a ? "DestOutputProfile" : "OutputConditionIdentifier").isNull()) {
    const intent = doc.newDictionary();
    intent.put("Type", doc.newName("OutputIntent"));
    intent.put("S", doc.newName(a ? "GTS_PDFA1" : "GTS_PDFX"));
    if (a) {
      intent.put("OutputConditionIdentifier", doc.newString("sRGB IEC61966-2.1"));
      intent.put("Info", doc.newString("sRGB IEC61966-2.1"));
      const profile = doc.newDictionary();
      profile.put("N", 3);
      intent.put("DestOutputProfile", doc.addStream(srgbProfile(), profile));
    } else {
      const condition = CONDITIONS[options.intent ?? "FOGRA39"];
      intent.put("OutputConditionIdentifier", doc.newString(condition.id));
      intent.put("OutputCondition", doc.newString(condition.info));
      intent.put("Info", doc.newString(condition.info));
      intent.put("RegistryName", doc.newString("http://www.color.org"));
    }
    const wanted = a ? "GTS_PDFA1" : "GTS_PDFX";
    const all = doc.newArray();
    for (const other of items(root.get("OutputIntents"))) if (nameOf(other.get("S")) !== wanted) all.push(other);
    all.push(doc.addObject(intent));
    root.put("OutputIntents", all);
  }

  if (!doc.getTrailer().get("ID").isArray()) {
    // Any sixteen bytes that are this file's own.
    const seed = `${now.getTime()}|${doc.countObjects()}|${text("Title")}|${text("CreationDate")}`;
    const bytes = Array.from({ length: 16 }, (_, k) => (crc32(new TextEncoder().encode(`${seed}|${k}`)) >>> (8 * (k % 4))) & 255);
    const id = doc.newArray();
    id.push(doc.newByteString(bytes));
    id.push(doc.newByteString(bytes));
    doc.getTrailer().put("ID", id);
  }
  // The file is of the version its standard is built on, whatever it was made as.
  root.delete("Version");
}

/**
 * Convert `doc` and return the result. `doc` is changed and must not be used
 * afterwards: hand in a copy. `reopen` reads bytes back as a document, for
 * the check that the result is what it says it is.
 */
export function convertToStandard(doc: Doc, options: StandardOptions, reopen: (bytes: Uint8Array) => Doc, now = new Date()): StandardResult {
  const { standard } = options;
  if (options.bleed !== undefined && !(options.bleed >= 0 && options.bleed <= 72)) throw new Error("The bleed must be between 0 and 72 points");
  const before = look(doc, standard, options);
  const stuck = before.filter((p) => !p.fix || (p.loss && !options.allowLoss));
  if (stuck.length) return { fixed: [], remaining: stuck.map(plain) };

  for (const problem of before) problem.fix!(doc);
  // Putting one thing right can bring in another: a field drawn anew is drawn in a font that then has to be put in the file.
  for (const problem of look(doc, standard, options)) if (problem.fix && (!problem.loss || options.allowLoss)) problem.fix(doc);
  mark(doc, standard, options, now);
  const old = isOld(standard);
  // The older standards know neither packed objects nor the packed index that goes with them.
  const buffer = doc.saveToBuffer(`garbage=4,compress=yes,objstms=${old ? "no" : "yes"},encrypt=none`);
  const bytes = buffer.asUint8Array().slice();
  // Given back at once: with a file of hundreds of megabytes there is not the room to keep this and read the copy again.
  buffer.destroy();
  const version = old ? "1.4" : "1.7";
  bytes.set(new TextEncoder().encode(`%PDF-${version}`), 0);

  const made = reopen(bytes);
  let remaining: StandardProblem[];
  try {
    remaining = look(made, standard, options).map(plain);
  } finally {
    made.destroy();
  }
  // A file is only handed over when nothing more is found against it.
  return remaining.length ? { fixed: [], remaining } : { bytes, fixed: before.map(plain), remaining: [] };
}
