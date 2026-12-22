/// Reading what a viewer needs to get around a document and describe it:
/// bookmarks, the links on a page, and the document's properties.
///
/// Everything here reads the PDF's own objects and changes nothing. MuPDF has
/// calls for bookmarks and links, but its outline loader throws on a looping
/// outline, and its destinations lose the known coordinate when the other is
/// left blank on a rotated page.
import type * as MuPDF from "mupdf";
import type { Point, Rect } from "./types";

/** Where a bookmark or link leads. All three are null when it leads nowhere that can be followed. */
interface Target {
  /** Zero-based page. */
  page: number | null;
  /** The spot on that page, in page space; null when only the page is named. */
  at: Point | null;
  /**
   * An address outside the document, exactly as the file gives it. It can use
   * any scheme, so check it before opening it.
   */
  uri: string | null;
}

/** One bookmark and those under it. */
export interface OutlineNode extends Target {
  title: string;
  /** Whether the file asks for the children to be shown. */
  open: boolean;
  children: OutlineNode[];
}

/** A clickable area on a page. */
export interface PageLink extends Target {
  bounds: Rect;
}

export interface DocumentProperties {
  title: string | null;
  author: string | null;
  subject: string | null;
  keywords: string | null;
  /** The program the document was written in. */
  creator: string | null;
  /** The program that made the PDF. */
  producer: string | null;
  /** ISO 8601, with the file's own time zone, or without one where the file gives none. */
  created: string | null;
  modified: string | null;
  /** Such as "1.7". */
  version: string;
  pageCount: number;
  encrypted: boolean;
  hasForm: boolean;
  tagged: boolean;
}

/** Limits that only a damaged or hostile file reaches. */
const MAX_DEPTH = 64;
const MAX_OUTLINE_ITEMS = 20_000;

const nowhere = (): Target => ({ page: null, at: null, uri: null });

/**
 * `object.get(key)`, for an object that may be missing: mupdf.js throws when
 * `get` is called on the null object that stands for a missing entry.
 */
function get(object: MuPDF.PDFObject, key: string | number): MuPDF.PDFObject {
  return object.isNull() ? object : object.get(key);
}

/** A page's visible box, rotation and unit, from its own entries (loading the page is much slower). */
function pageFrame(page: MuPDF.PDFObject) {
  const box = (name: string): Rect | null => {
    const value = page.getInheritable(name);
    if (!value.isArray() || value.length < 4) return null;
    const rect = normalise([0, 1, 2, 3].map((k) => value.get(k).asNumber()) as Rect);
    return rect[2] - rect[0] >= 1 && rect[3] - rect[1] >= 1 ? rect : null;
  };
  let [x0, y0, x1, y1] = box("MediaBox") ?? [0, 0, 612, 792];
  const crop = box("CropBox");
  if (crop) {
    const cut: Rect = [Math.max(x0, crop[0]), Math.max(y0, crop[1]), Math.min(x1, crop[2]), Math.min(y1, crop[3])];
    if (cut[2] - cut[0] >= 1 && cut[3] - cut[1] >= 1) [x0, y0, x1, y1] = cut;
  }
  const unit = page.get("UserUnit");
  const scale = unit.isNumber() && unit.asNumber() > 0 ? unit.asNumber() : 1;
  const rotate = page.getInheritable("Rotate");
  const quarter = rotate.isNumber() ? ((Math.round(rotate.asNumber() / 90) % 4) + 4) % 4 : 0;
  const sideways = quarter % 2 === 1;
  return {
    width: (sideways ? y1 - y0 : x1 - x0) * scale,
    height: (sideways ? x1 - x0 : y1 - y0) * scale,
    /** The PDF coordinates of the corner that shows at the top-left. */
    corner: ([[x0, y1], [x0, y0], [x1, y0], [x1, y1]] as Point[])[quarter],
    /** PDF coordinates (origin bottom-left, y up, unrotated) to page space. */
    toPage(x: number, y: number): Point {
      const [u, v] = [[x - x0, y1 - y], [y - y0, x - x0], [x1 - x, y - y0], [y1 - y, x1 - x]][quarter];
      return [u * scale, v * scale];
    },
  };
}

function normalise([a, b, c, d]: Rect): Rect {
  return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
}

/** Byte order, which is how the keys of a name tree are sorted. */
function compare(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < a.length && i < b.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/** Turns destinations and actions into targets; remembers what it has looked up, so make one per request. */
function createResolver(doc: MuPDF.PDFDocument) {
  const root = doc.getTrailer().get("Root");
  const count = doc.countPages();
  /** For each page tree node looked at: the pages that come before each of its children. */
  const offsets = new Map<number, Map<number, number>>();

  /** A page's number, found by climbing the page tree and counting what comes before. */
  function pageNumber(page: MuPDF.PDFObject): number | null {
    if (!page.isIndirect() || !page.isDictionary()) return null;
    let index = 0;
    let node = page;
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      const parent = node.get("Parent");
      if (!parent.isDictionary()) return depth > 0 && index < count ? index : null;
      let before = offsets.get(parent.asIndirect());
      if (!before) {
        before = new Map();
        const kids = parent.get("Kids");
        let sum = 0;
        for (let i = 0; i < kids.length; i++) {
          const kid = kids.get(i);
          before.set(kid.asIndirect(), sum);
          sum += get(kid, "Kids").isArray() ? get(kid, "Count").asNumber() : 1;
        }
        offsets.set(parent.asIndirect(), before);
      }
      const here = before.get(node.asIndirect());
      // A page that was removed from the document can still be pointed at.
      if (here === undefined) return null;
      index += here;
      node = parent;
    }
    return null;
  }

  /**
   * Look a key up in the tree of named destinations. With `prune`, branches
   * whose stated range excludes the key are skipped.
   */
  function inNameTree(key: Uint8Array, prune: boolean): MuPDF.PDFObject | null {
    const seen = new Set<number>();
    function search(node: MuPDF.PDFObject, depth: number): MuPDF.PDFObject | null {
      if (depth > MAX_DEPTH || !node.isDictionary()) return null;
      if (node.isIndirect()) {
        if (seen.has(node.asIndirect())) return null;
        seen.add(node.asIndirect());
      }
      const limits = node.get("Limits");
      if (prune && limits.isArray() && limits.length === 2) {
        if (compare(key, limits.get(0).asByteString()) < 0 || compare(key, limits.get(1).asByteString()) > 0) return null;
      }
      const names = node.get("Names");
      for (let i = 0; i + 1 < names.length; i += 2) {
        const name = names.get(i);
        if (name.isString() && compare(key, name.asByteString()) === 0) return names.get(i + 1);
      }
      const kids = node.get("Kids");
      for (let i = 0; i < kids.length; i++) {
        const found = search(kids.get(i), depth + 1);
        if (found) return found;
      }
      return null;
    }
    return search(root.get("Names", "Dests"), 0);
  }

  function named(dest: MuPDF.PDFObject): MuPDF.PDFObject | null {
    // Names belong to the catalog's Dests dictionary and strings to the name
    // tree, but files mix the two up, so each falls back to the other.
    const isName = dest.isName();
    const text = isName ? dest.asName() : dest.asString();
    const key = isName ? new TextEncoder().encode(text) : dest.asByteString();
    const dict = get(root.get("Dests"), text);
    if (isName && !dict.isNull()) return dict;
    // The second pass is for trees whose stated ranges are wrong.
    return inNameTree(key, true) ?? inNameTree(key, false) ?? (dict.isNull() ? null : dict);
  }

  /** A destination in any of its forms: a name, a string, a dictionary holding one, or the array itself. */
  function destination(dest: MuPDF.PDFObject): Target {
    for (let hop = 0; hop < 4; hop++) {
      if (dest.isArray()) return explicit(dest);
      if (dest.isDictionary()) dest = dest.get("D");
      else if (dest.isName() || dest.isString()) {
        const found = named(dest);
        if (!found) break;
        dest = found;
      } else break;
    }
    return nowhere();
  }

  /** [page /XYZ left top zoom] and its relatives. */
  function explicit(dest: MuPDF.PDFObject): Target {
    const first = dest.get(0);
    // A bare number belongs to links into other files, but turns up in local ones too.
    const page = first.isNumber() ? first.asNumber() : pageNumber(first);
    if (page === null || !Number.isInteger(page) || page < 0 || page >= count) return nowhere();
    const value = (i: number) => (dest.get(i).isNumber() ? dest.get(i).asNumber() : null);
    const kind = dest.get(1).asName();
    let x: number | null = null;
    let y: number | null = null;
    let corners: Rect | null = null;
    if (kind === "XYZ") [x, y] = [value(2), value(3)];
    else if (kind === "FitH" || kind === "FitBH") y = value(2);
    else if (kind === "FitV" || kind === "FitBV") x = value(2);
    else if (kind === "FitR") {
      const n = [value(2), value(3), value(4), value(5)];
      if (n.every((v) => v !== null)) corners = n as Rect;
    }
    if (x === null && y === null && !corners) return { page, at: null, uri: null };
    const frame = pageFrame(doc.findPage(page));
    let at: Point;
    if (corners) {
      const [ax, ay] = frame.toPage(corners[0], corners[1]);
      const [bx, by] = frame.toPage(corners[2], corners[3]);
      at = [Math.min(ax, bx), Math.min(ay, by)];
    } else {
      // A coordinate left out means the page's own edge, as seen on screen.
      at = frame.toPage(x ?? frame.corner[0], y ?? frame.corner[1]);
    }
    const clamp = (v: number, max: number) => Math.min(Math.max(v, 0), max);
    return { page, at: [clamp(at[0], frame.width), clamp(at[1], frame.height)], uri: null };
  }

  /**
   * Where a bookmark or link annotation leads. `from` is the page a link is
   * on, for "next page" and the like. Actions that would run something or
   * open another file (JavaScript, Launch, GoToR) are not followed.
   */
  function target(item: MuPDF.PDFObject, from?: number): Target {
    const dest = item.get("Dest");
    if (!dest.isNull()) return destination(dest);
    const action = item.get("A");
    const kind = get(action, "S").asName();
    if (kind === "GoTo") return destination(get(action, "D"));
    if (kind === "URI") return { page: null, at: null, uri: get(action, "URI").asString() || null };
    if (kind === "Named") {
      const name = get(action, "N").asName();
      const page =
        name === "FirstPage" ? 0
        : name === "LastPage" ? count - 1
        : from !== undefined && name === "NextPage" ? from + 1
        : from !== undefined && name === "PrevPage" ? from - 1
        : -1;
      if (page >= 0 && page < count) return { page, at: null, uri: null };
    }
    return nowhere();
  }

  return { target };
}

/** The document's bookmarks, as a tree; empty when it has none. */
export function outline(doc: MuPDF.PDFDocument): OutlineNode[] {
  const { target } = createResolver(doc);
  const seen = new Set<number>();
  let left = MAX_OUTLINE_ITEMS;

  /** The items chained from `item` by their Next entries. */
  function siblings(item: MuPDF.PDFObject, depth: number): OutlineNode[] {
    const nodes: OutlineNode[] = [];
    while (depth < MAX_DEPTH && left > 0 && item.isDictionary()) {
      // Meeting an item twice means the chain loops.
      if (item.isIndirect()) {
        if (seen.has(item.asIndirect())) break;
        seen.add(item.asIndirect());
      }
      left--;
      const open = item.get("Count");
      nodes.push({
        title: item.get("Title").asString().replace(/\p{Cc}+/gu, " ").trim(),
        ...target(item),
        open: open.isNumber() && open.asNumber() > 0,
        children: siblings(item.get("First"), depth + 1),
      });
      item = item.get("Next");
    }
    return nodes;
  }

  return siblings(doc.getTrailer().get("Root", "Outlines", "First"), 0);
}

/** The links on a page that lead somewhere, in the order the page lists them (later ones lie on top). */
export function links(doc: MuPDF.PDFDocument, pageIndex: number): PageLink[] {
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= doc.countPages()) {
    throw new Error(`Page ${pageIndex} is out of range`);
  }
  const page = doc.findPage(pageIndex);
  const annots = page.get("Annots");
  if (!annots.isArray()) return [];
  const { target } = createResolver(doc);
  const frame = pageFrame(page);
  const found: PageLink[] = [];
  for (let i = 0; i < annots.length; i++) {
    const annot = annots.get(i);
    if (get(annot, "Subtype").asName() !== "Link") continue;
    const rect = annot.get("Rect");
    if (!rect.isArray() || rect.length < 4) continue;
    const to = target(annot, pageIndex);
    if (to.page === null && to.uri === null) continue;
    const [ax, ay] = frame.toPage(rect.get(0).asNumber(), rect.get(1).asNumber());
    const [bx, by] = frame.toPage(rect.get(2).asNumber(), rect.get(3).asNumber());
    found.push({ bounds: normalise([ax, ay, bx, by]), ...to });
  }
  return found;
}

/**
 * A PDF date, `D:YYYYMMDDHHmmSS+HH'mm'`, as ISO 8601. Everything after the
 * year may be missing, as may the "D:" and the apostrophes. Null when it is
 * not a date.
 */
export function parsePdfDate(text: string): string | null {
  const match = /^\s*(?:D:)?\s*(\d{4})(?:(\d\d)(?:(\d\d)(?:(\d\d)(?:(\d\d)(\d\d)?)?)?)?)?\s*(?:(Z)|([+-])(\d\d)(?:'?(\d\d))?)?[\s'0-9]*$/i.exec(text);
  if (!match) return null;
  const [, year, month = "01", day = "01", hour = "00", minute = "00", second = "00", utc, sign, zoneHour, zoneMinute = "00"] = match;
  const days = new Date(Date.UTC(2000 + (Number(year) % 400), Number(month), 0)).getUTCDate();
  if (+month < 1 || +month > 12 || +day < 1 || +day > days || +hour > 23 || +minute > 59 || +second > 59) return null;
  let zone = "";
  if (utc) zone = "Z";
  else if (sign && +zoneHour <= 23 && +zoneMinute <= 59) zone = `${sign}${zoneHour}:${zoneMinute}`;
  return `${year}-${month}-${day}T${hour}:${minute}:${second}${zone}`;
}

/** What the file says about itself. Only the Info dictionary is read, not XMP metadata. */
export function properties(doc: MuPDF.PDFDocument): DocumentProperties {
  const trailer = doc.getTrailer();
  const info = trailer.get("Info");
  const root = trailer.get("Root");
  const text = (key: string): string | null => {
    const value = get(info, key);
    return (value.isString() && value.asString().replace(/\0+$/, "")) || null;
  };
  const date = (key: string) => {
    const value = text(key);
    return value === null ? null : parsePdfDate(value);
  };
  const form = root.get("AcroForm");
  const version = doc.getVersion();
  return {
    title: text("Title"),
    author: text("Author"),
    subject: text("Subject"),
    keywords: text("Keywords"),
    creator: text("Creator"),
    producer: text("Producer"),
    created: date("CreationDate"),
    modified: date("ModDate"),
    version: `${Math.floor(version / 10)}.${version % 10}`,
    pageCount: doc.countPages(),
    encrypted: !trailer.get("Encrypt").isNull(),
    // Some files carry an empty form dictionary.
    hasForm: get(form, "Fields").length > 0 || !get(form, "XFA").isNull(),
    tagged: root.get("MarkInfo", "Marked").valueOf() === true,
  };
}
