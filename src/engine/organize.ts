/// Organizing pages: inserting, merging, replacing, cropping, resizing,
/// numbering and splitting. Every function changes (or reads) the open document
/// directly; making a change one undo step is the caller's business.
///
/// Page indices are zero-based. Lengths are PDF points as the reader sees the
/// page: after rotation, and with /UserUnit applied. Every function checks its
/// input before it changes anything.
import type * as MuPDF from "mupdf";
import { outline } from "./navigation";
import type { LabelRange, Margins, PageBoxes, PageSize, SplitBy, SplitPart } from "./organize-types";

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;
type GraftMap = MuPDF.PDFGraftMap;
/** [left, bottom, right, top] in PDF user space. */
type Box = [number, number, number, number];

const MAX_DEPTH = 64;
const MAX_OUTLINE_ITEMS = 20_000;
const MIN_SIZE = 1;
const MAX_SIZE = 14_400;
/** How files made by splitting are written: as the engine writes extracted pages. */
const SAVE_OPTIONS = "garbage=4,compress=yes,objstms=yes";

// ---------------------------------------------------------------------------
// Reading objects
// ---------------------------------------------------------------------------

/** `object.get(key)`, for an object that may be missing: mupdf.js throws on `get` of a null object. */
function get(object: Obj, key: string | number): Obj {
  return object.isNull() ? object : object.get(key);
}

const catalog = (doc: Doc): Obj => doc.getTrailer().get("Root");

function numbers(value: Obj): number[] {
  return Array.from({ length: value.length }, (_, i) => value.get(i).asNumber());
}

function boxOf(page: Obj, name: string): Box | null {
  const value = page.getInheritable(name);
  if (!value.isArray() || value.length < 4) return null;
  const [a, b, c, d] = numbers(value);
  const box: Box = [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
  return box[2] - box[0] >= 1 && box[3] - box[1] >= 1 ? box : null;
}

/** A page's sheet, visible box, quarter turns clockwise and unit, read without loading the page. */
function frameOf(page: Obj) {
  const media = boxOf(page, "MediaBox") ?? ([0, 0, 612, 792] as Box);
  let visible = media;
  const crop = boxOf(page, "CropBox");
  if (crop) {
    const cut: Box = [Math.max(media[0], crop[0]), Math.max(media[1], crop[1]), Math.min(media[2], crop[2]), Math.min(media[3], crop[3])];
    if (cut[2] - cut[0] >= 1 && cut[3] - cut[1] >= 1) visible = cut;
  }
  const rotate = page.getInheritable("Rotate");
  const quarter = rotate.isNumber() ? ((Math.round(rotate.asNumber() / 90) % 4) + 4) % 4 : 0;
  const unit = page.get("UserUnit");
  return { media, visible, quarter, unit: unit.isNumber() && unit.asNumber() > 0 ? unit.asNumber() : 1 };
}

// ---------------------------------------------------------------------------
// Checking input
// ---------------------------------------------------------------------------

function checkPages(doc: Doc, pages: number[]): number[] {
  const count = doc.countPages();
  const unique = [...new Set(pages)].sort((a, b) => a - b);
  if (!unique.length) throw new Error("No pages are in the list.");
  if (unique.some((i) => !Number.isInteger(i) || i < 0 || i >= count)) throw new Error("The page number is out of range.");
  return unique;
}

function checkGap(doc: Doc, at: number) {
  if (!Number.isInteger(at) || at < 0 || at > doc.countPages()) throw new Error("The page number is out of range.");
}

function checkRun(doc: Doc, from: number, count: number) {
  if (!Number.isInteger(count) || count < 1) throw new Error("The number of pages must be 1 or more.");
  if (!Number.isInteger(from) || from < 0 || from + count > doc.countPages()) throw new Error("The page number is out of range.");
}

function checkSize(size: PageSize) {
  for (const side of [size.width, size.height]) {
    if (!(side >= MIN_SIZE && side <= MAX_SIZE)) throw new Error("Each side of a page must be from 1 to 14,400 points.");
  }
}

// ---------------------------------------------------------------------------
// Inherited page attributes
// ---------------------------------------------------------------------------

/**
 * Give a page its own value for an attribute it could otherwise pick up from
 * the page tree above it: `value` if there is one, else `fallback` if something
 * would be inherited, else nothing.
 */
function setOwn(page: Obj, key: string, value: Obj | null, fallback: () => unknown) {
  if (value) page.put(key, value);
  else {
    page.delete(key);
    if (!page.getInheritable(key).isNull()) page.put(key, fallback());
  }
}

/** Make `target` show what `source` shows, wherever each keeps its attributes. */
function copyContent(map: GraftMap, source: Obj, target: Obj) {
  const inherited = (key: string) => {
    const value = source.getInheritable(key);
    return value.isNull() ? null : map.graftObject(value);
  };
  const own = (key: string) => {
    const value = source.get(key);
    return value.isNull() ? null : map.graftObject(value);
  };
  setOwn(target, "MediaBox", inherited("MediaBox"), () => [0, 0, 612, 792]);
  setOwn(target, "CropBox", inherited("CropBox"), () => target.getInheritable("MediaBox"));
  setOwn(target, "Rotate", inherited("Rotate"), () => 0);
  setOwn(target, "Resources", inherited("Resources"), () => ({}));
  for (const key of ["BleedBox", "TrimBox", "ArtBox", "UserUnit", "Contents", "Group"]) {
    const value = own(key);
    if (value) target.put(key, value);
    else target.delete(key);
  }
}

/**
 * Run `insert`, which adds pages one by one and looks each up. MuPDF's page
 * lookup table is thrown away by every insertion and would be rebuilt by every
 * lookup, which takes seconds for a few thousand pages.
 */
function whileInserting<T>(doc: Doc, insert: () => T): T {
  doc.setPageTreeCache(false);
  try {
    return insert();
  } finally {
    doc.setPageTreeCache(true);
  }
}

// ---------------------------------------------------------------------------
// Blank pages
// ---------------------------------------------------------------------------

/** Put `count` empty pages of the given size before page `at` (`at` = page count adds them at the end). */
export function insertBlankPages(doc: Doc, at: number, count: number, size: PageSize): void {
  checkGap(doc, at);
  if (!Number.isInteger(count) || count < 1 || count > 10_000) throw new Error("You can insert from 1 to 10,000 pages at one time.");
  checkSize(size);
  whileInserting(doc, () => {
    for (let i = 0; i < count; i++) {
      doc.insertPage(at + i, doc.addPage([0, 0, size.width, size.height], 0, {}, ""));
      const page = doc.findPage(at + i);
      setOwn(page, "CropBox", null, () => [0, 0, size.width, size.height]);
      if (!page.getInheritable("Rotate").isNull()) page.put("Rotate", 0);
    }
  });
}

// ---------------------------------------------------------------------------
// Copying pages from another document
// ---------------------------------------------------------------------------

/**
 * Copies what refers to pages: destinations, actions, annotations. MuPDF's
 * graft map copies a referenced object with everything it leads to, so a
 * reference to a page would drag the source's whole page tree along; anything
 * that may hold one goes through here instead.
 */
function createCopier(doc: Doc, source: Doc, map: GraftMap) {
  /** Source object number to the object that stands for it here: pages, annotations, form fields. */
  const made = new Map<number, Obj>();
  /** Source page index to the page here, for destinations that give a number. */
  const byIndex = new Map<number, Obj>();
  let names: Map<string, Obj> | null = null;

  /** The named destinations of the source, from both places the format keeps them. */
  function namedDestinations(): Map<string, Obj> {
    if (names) return names;
    names = new Map();
    const root = catalog(source);
    const seen = new Set<number>();
    const walk = (node: Obj, depth: number) => {
      if (depth > MAX_DEPTH || !node.isDictionary()) return;
      if (node.isIndirect()) {
        if (seen.has(node.asIndirect())) return;
        seen.add(node.asIndirect());
      }
      const pairs = node.get("Names");
      for (let i = 0; i + 1 < pairs.length; i += 2) {
        if (pairs.get(i).isString()) names!.set(pairs.get(i).asString(), pairs.get(i + 1));
      }
      const kids = node.get("Kids");
      for (let i = 0; i < kids.length; i++) walk(kids.get(i), depth + 1);
    };
    walk(get(root.get("Names"), "Dests"), 0);
    const dictionary = root.get("Dests");
    if (dictionary.isDictionary()) dictionary.forEach((value, key) => names!.set(String(key), value));
    return names;
  }

  /**
   * A destination as an explicit array pointing at the copied page, or null
   * when it leads to a page that was not copied. Named destinations are written
   * out, so that equal names in two documents cannot be confused.
   */
  function destination(value: Obj): Obj | null {
    for (let hop = 0; hop < 4 && !value.isArray(); hop++) {
      if (value.isDictionary()) value = value.get("D");
      else if (value.isName() || value.isString()) {
        value = namedDestinations().get(value.isName() ? value.asName() : value.asString()) ?? source.newNull();
      } else return null;
    }
    if (!value.isArray() || value.length < 1) return null;
    const first = value.get(0);
    const page = first.isNumber() ? byIndex.get(first.asNumber()) : first.isIndirect() ? made.get(first.asIndirect()) : undefined;
    if (!page) return null;
    const array = doc.newArray();
    array.push(page);
    for (let i = 1; i < value.length; i++) array.push(map.graftObject(value.get(i)));
    return array;
  }

  /** A copy of a value in which references to copied things point at the copies, and to other pages and annotations are dropped. */
  function value(item: Obj, depth = 0): Obj {
    if (depth > MAX_DEPTH) return doc.newNull();
    if (item.isIndirect()) {
      const known = made.get(item.asIndirect());
      if (known) return known;
      if (item.isStream()) return map.graftObject(item);
      if (item.isDictionary()) {
        const type = item.get("Type").isName() ? item.get("Type").asName() : "";
        if (["Page", "Pages", "Annot"].includes(type) || !item.get("P").isNull() || !item.get("Parent").isNull() || !item.get("FT").isNull()) {
          return doc.newNull();
        }
      }
    }
    if (item.isArray()) {
      const array = doc.newArray();
      for (let i = 0; i < item.length; i++) array.push(value(item.get(i), depth + 1));
      return array;
    }
    if (item.isDictionary()) {
      const dictionary = doc.newDictionary();
      item.forEach((entry, key) => dictionary.put(key, value(entry, depth + 1)));
      return dictionary;
    }
    return map.graftObject(item);
  }

  /** An action, or null when all it does is go to a page that was not copied. */
  function action(item: Obj, depth = 0): Obj | null {
    if (!item.isDictionary() || depth > 8) return null;
    const goTo = get(item, "S").isName() && item.get("S").asName() === "GoTo";
    const copy = doc.newDictionary();
    if (goTo) {
      const to = destination(item.get("D"));
      if (!to) return null;
      copy.put("S", doc.newName("GoTo"));
      copy.put("D", to);
    }
    item.forEach((entry, key) => {
      if (key === "Next") {
        if (entry.isArray()) {
          const list = doc.newArray();
          for (let i = 0; i < entry.length; i++) {
            const next = action(entry.get(i), depth + 1);
            if (next) list.push(next);
          }
          copy.put(key, list);
        } else {
          const next = action(entry, depth + 1);
          if (next) copy.put(key, next);
        }
      } else if (!goTo) copy.put(key, value(entry));
    });
    return copy;
  }

  return { made, byIndex, destination, action, value };
}

type Copier = ReturnType<typeof createCopier>;

/** Fill the copy of one annotation (or of a form field's widget). */
function fillAnnotation(doc: Doc, map: GraftMap, copier: Copier, source: Obj, copy: Obj, page: Obj) {
  source.forEach((entry, key) => {
    switch (key) {
      case "P":
        copy.put(key, page);
        break;
      case "Popup":
      case "IRT":
      case "Parent": {
        const to = entry.isIndirect() ? copier.made.get(entry.asIndirect()) : undefined;
        if (to) copy.put(key, to);
        break;
      }
      case "Dest": {
        const to = copier.destination(entry);
        if (to) copy.put(key, to);
        break;
      }
      case "A": {
        const to = copier.action(entry);
        if (to) copy.put(key, to);
        break;
      }
      case "AA": {
        const actions = doc.newDictionary();
        entry.forEach((one, trigger) => {
          const to = copier.action(one);
          if (to) actions.put(trigger, to);
        });
        copy.put(key, actions);
        break;
      }
      // The document's structure tree is not copied, so no pointing into it.
      case "StructParent":
        break;
      default:
        copy.put(key, map.graftObject(entry));
    }
  });
  if (copy.get("IRT").isNull()) copy.delete("RT");
}

/** Whether a link goes somewhere after copying: to a copied page, or out of the document. */
function linkLeadsSomewhere(copier: Copier, link: Obj): boolean {
  const dest = link.get("Dest");
  if (!dest.isNull()) return copier.destination(dest) !== null;
  const action = link.get("A");
  return action.isNull() || copier.action(action) !== null;
}

/**
 * Append copies of a source page's annotations to the page that now stands for
 * it, keeping those `wanted` accepts. Returns the widgets copied, as
 * [source, copy] pairs, for the form to be rebuilt from.
 */
function copyAnnotations(doc: Doc, map: GraftMap, copier: Copier, from: Obj, to: Obj, wanted: (subtype: string) => boolean): [Obj, Obj][] {
  const list = from.get("Annots");
  if (!list.isArray()) return [];
  const chosen: [Obj, Obj][] = [];
  const widgets: [Obj, Obj][] = [];
  for (let i = 0; i < list.length; i++) {
    const annot = list.get(i);
    if (!annot.isDictionary()) continue;
    const subtype = annot.get("Subtype").isName() ? annot.get("Subtype").asName() : "";
    if (!wanted(subtype) || (subtype === "Link" && !linkLeadsSomewhere(copier, annot))) continue;
    // A pop-up goes with the annotation it belongs to.
    if (subtype === "Popup") {
      const parent = annot.get("Parent");
      const kind = parent.isDictionary() && parent.get("Subtype").isName() ? parent.get("Subtype").asName() : "";
      if (!wanted(kind)) continue;
    }
    const copy = doc.addObject(doc.newDictionary());
    if (annot.isIndirect()) copier.made.set(annot.asIndirect(), copy);
    chosen.push([annot, copy]);
    if (subtype === "Widget") widgets.push([annot, copy]);
  }
  if (!chosen.length) return [];
  if (!to.get("Annots").isArray()) to.put("Annots", doc.newArray());
  // Filled only once all exist, since replies and pop-ups refer to each other.
  for (const [annot, copy] of chosen) {
    fillAnnotation(doc, map, copier, annot, copy, to);
    to.get("Annots").push(copy);
  }
  return widgets;
}

// ---------------------------------------------------------------------------
// Form fields
// ---------------------------------------------------------------------------

/**
 * Rebuild the field tree above copied widgets and enter it in this document's
 * form. A top-level field whose name is already taken is renamed with a number,
 * so that it keeps its own value rather than merging with the other.
 */
function copyFields(doc: Doc, source: Doc, map: GraftMap, copier: Copier, widgets: [Obj, Obj][]) {
  if (!widgets.length) return;
  const roots: Obj[] = [];
  const copies: Obj[] = [];
  for (const [widget, copy] of widgets) {
    let child = copy;
    let node = widget;
    copies.push(copy);
    // A signature cannot stay valid in another file: keep its appearance, not its claim.
    if (node.getInheritable("FT").isName() && node.getInheritable("FT").asName() === "Sig") copy.delete("V");
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      const parent = node.get("Parent");
      if (!parent.isDictionary() || !parent.isIndirect()) {
        roots.push(child);
        break;
      }
      let above = copier.made.get(parent.asIndirect());
      const fresh = !above;
      if (!above) {
        above = doc.addObject(doc.newDictionary());
        copier.made.set(parent.asIndirect(), above);
        const made = above;
        parent.forEach((entry, key) => {
          if (key === "Parent" || key === "Kids" || key === "P") return;
          if (key === "V" && parent.getInheritable("FT").isName() && parent.getInheritable("FT").asName() === "Sig") return;
          made.put(key, copier.value(entry));
        });
        made.put("Kids", doc.newArray());
        copies.push(above);
      }
      above.get("Kids").push(child);
      child.put("Parent", above);
      if (!fresh) break;
      child = above;
      node = parent;
    }
  }

  const root = catalog(doc);
  if (!root.get("AcroForm").isDictionary()) root.put("AcroForm", doc.addObject({ Fields: doc.newArray() }));
  const form = root.get("AcroForm");
  if (!form.get("Fields").isArray()) form.put("Fields", doc.newArray());
  const fields = form.get("Fields");

  const nameOf = (field: Obj) => (field.get("T").isString() ? field.get("T").asString() : null);
  const taken = new Set<string>();
  for (let i = 0; i < fields.length; i++) {
    const name = nameOf(fields.get(i));
    if (name !== null) taken.add(name);
  }
  const renamed = new Map<string, string>();
  const incoming = new Set(roots.map(nameOf));
  for (const field of roots) {
    const name = nameOf(field);
    if (name !== null && taken.has(name)) {
      let next = renamed.get(name);
      if (!next) {
        let n = 2;
        while (taken.has(`${name}_${n}`) || incoming.has(`${name}_${n}`)) n++;
        renamed.set(name, (next = `${name}_${n}`));
      }
      field.put("T", doc.newString(next));
    }
    fields.push(field);
  }

  const sourceForm = catalog(source).get("AcroForm");
  if (!sourceForm.isDictionary()) return;

  // The fonts that default appearances name live in the form's resources.
  const fontNames = new Map<string, string>();
  const theirs = get(sourceForm.get("DR"), "Font");
  if (theirs.isDictionary()) {
    if (!form.get("DR").isDictionary()) form.put("DR", doc.newDictionary());
    if (!form.get("DR").get("Font").isDictionary()) form.get("DR").put("Font", doc.newDictionary());
    const ours = form.get("DR").get("Font");
    const base = (font: Obj) => (get(font, "BaseFont").isName() ? font.get("BaseFont").asName() : "");
    theirs.forEach((font, key) => {
      let name = String(key);
      const present = ours.get(name);
      if (!present.isNull() && base(present) === base(font)) return;
      if (!present.isNull()) {
        let n = 2;
        while (!ours.get(`${key}_${n}`).isNull()) n++;
        name = `${key}_${n}`;
        fontNames.set(String(key), name);
      }
      ours.put(name, map.graftObject(font));
    });
  }
  // Defaults that fields took from their own form must now travel with them.
  for (const field of roots) {
    for (const key of ["DA", "Q"]) {
      const value = sourceForm.get(key);
      if (!value.isNull() && field.get(key).isNull()) field.put(key, map.graftObject(value));
    }
  }
  if (fontNames.size) {
    for (const item of new Set([...copies, ...roots])) {
      const da = item.get("DA");
      if (!da.isString()) continue;
      const text = da.asString().replace(/\/([^\s/]+)(?=\s+[\d.]+\s+Tf)/g, (all, name: string) => (fontNames.has(name) ? "/" + fontNames.get(name) : all));
      item.put("DA", doc.newString(text));
    }
  }
  if (form.get("DA").isNull() && !sourceForm.get("DA").isNull()) form.put("DA", map.graftObject(sourceForm.get("DA")));
  if (sourceForm.get("NeedAppearances").valueOf() === true) form.put("NeedAppearances", true);
  const order = sourceForm.get("CO");
  for (let i = 0; i < order.length; i++) {
    const field = order.get(i);
    const copy = field.isIndirect() ? copier.made.get(field.asIndirect()) : undefined;
    if (!copy) continue;
    if (!form.get("CO").isArray()) form.put("CO", doc.newArray());
    form.get("CO").push(copy);
  }
}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

/** List the source's layers in this document too, so that copied content can still be shown and hidden, and hidden layers stay hidden. */
function copyLayers(doc: Doc, source: Doc, map: GraftMap) {
  const theirs = catalog(source).get("OCProperties");
  const groups = get(theirs, "OCGs");
  if (!groups.isArray() || !groups.length) return;
  const root = catalog(doc);
  if (!root.get("OCProperties").isDictionary()) root.put("OCProperties", { OCGs: doc.newArray(), D: { Order: doc.newArray() } });
  const ours = root.get("OCProperties");
  if (!ours.get("OCGs").isArray()) ours.put("OCGs", doc.newArray());
  if (!ours.get("D").isDictionary()) ours.put("D", doc.newDictionary());
  const view = ours.get("D");
  const off = get(theirs.get("D"), "OFF");
  const hidden = new Set(Array.from({ length: off.length }, (_, i) => off.get(i).asIndirect()));
  for (let i = 0; i < groups.length; i++) {
    const group = groups.get(i);
    if (!group.isIndirect()) continue;
    const copy = map.graftObject(group);
    ours.get("OCGs").push(copy);
    if (view.get("Order").isArray()) view.get("Order").push(copy);
    if (hidden.has(group.asIndirect())) {
      if (!view.get("OFF").isArray()) view.put("OFF", doc.newArray());
      view.get("OFF").push(copy);
    }
  }
}

// ---------------------------------------------------------------------------
// Bookmarks
// ---------------------------------------------------------------------------

/** A bookmark about to be written. */
interface Mark {
  entries: [string, Obj][];
  open: boolean;
  children: Mark[];
}

/** The source's bookmarks, re-pointed at the copies. With `prune`, those that lead nowhere and have nothing under them are left out. */
function copyMarks(source: Doc, copier: Copier, prune: boolean): Mark[] {
  const seen = new Set<number>();
  let left = MAX_OUTLINE_ITEMS;
  function siblings(item: Obj, depth: number): Mark[] {
    const marks: Mark[] = [];
    while (depth < MAX_DEPTH && left > 0 && item.isDictionary()) {
      if (item.isIndirect()) {
        if (seen.has(item.asIndirect())) break;
        seen.add(item.asIndirect());
      }
      left--;
      const entries: [string, Obj][] = [];
      for (const key of ["Title", "C", "F"]) {
        if (!item.get(key).isNull()) entries.push([key, copier.value(item.get(key))]);
      }
      const dest = item.get("Dest");
      let leads = false;
      if (!dest.isNull()) {
        const to = copier.destination(dest);
        if (to) entries.push(["Dest", to]);
        leads = to !== null;
      } else if (!item.get("A").isNull()) {
        const to = copier.action(item.get("A"));
        if (to) entries.push(["A", to]);
        leads = to !== null;
      }
      const children = siblings(item.get("First"), depth + 1);
      const count = item.get("Count");
      if (!prune || leads || children.length) marks.push({ entries, open: count.isNumber() && count.asNumber() > 0, children });
      item = item.get("Next");
    }
    return marks;
  }
  return siblings(get(get(catalog(source), "Outlines"), "First"), 0);
}

/** How many lines a list of bookmarks shows, counting those under open ones. */
const shown = (marks: Mark[]): number => marks.reduce((n, m) => n + 1 + (m.open ? shown(m.children) : 0), 0);

/** Add bookmarks after the last one under `parent`. */
function appendMarks(doc: Doc, parent: Obj, marks: Mark[]) {
  let last: Obj | null = null;
  const seen = new Set<number>();
  for (let item = parent.get("First"); item.isDictionary(); item = item.get("Next")) {
    if (item.isIndirect()) {
      if (seen.has(item.asIndirect())) break;
      seen.add(item.asIndirect());
    }
    last = item;
  }
  for (const mark of marks) {
    const item = doc.addObject(doc.newDictionary());
    for (const [key, value] of mark.entries) item.put(key, value);
    item.put("Parent", parent);
    if (last) {
      last.put("Next", item);
      item.put("Prev", last);
    } else parent.put("First", item);
    parent.put("Last", item);
    last = item;
    if (mark.children.length) {
      appendMarks(doc, item, mark.children);
      item.put("Count", (mark.open ? 1 : -1) * shown(mark.children));
    }
  }
}

function addToOutline(doc: Doc, marks: Mark[]) {
  if (!marks.length) return;
  const root = catalog(doc);
  if (!root.get("Outlines").isDictionary()) root.put("Outlines", doc.addObject({ Type: doc.newName("Outlines") }));
  const top = root.get("Outlines");
  const before = top.get("Count").isNumber() ? Math.max(0, top.get("Count").asNumber()) : 0;
  appendMarks(doc, top, marks);
  top.put("Count", before + shown(marks));
}

// ---------------------------------------------------------------------------
// Merging
// ---------------------------------------------------------------------------

/** Copy the given source pages before page `at`, with their annotations, links, fields and layers. */
function importPages(doc: Doc, source: Doc, indices: number[], at: number): Copier {
  const map = doc.newGraftMap();
  const copier = createCopier(doc, source, map);
  const pages = whileInserting(doc, () =>
    indices.map((index, k) => {
      const from = source.findPage(index);
      map.graftPage(at + k, source, index);
      const to = doc.findPage(at + k);
      copyContent(map, from, to);
      copier.made.set(from.asIndirect(), to);
      copier.byIndex.set(index, to);
      return { from, to };
    }),
  );
  // Only now, with every page known, can links between them be followed.
  const widgets = pages.flatMap(({ from, to }) => copyAnnotations(doc, map, copier, from, to, () => true));
  copyFields(doc, source, map, copier, widgets);
  copyLayers(doc, source, map);
  return copier;
}

/**
 * Insert every page of `source` before page `at`, with annotations, links
 * among those pages and form fields, and return how many pages were added.
 * With `bookmarks`, the source's bookmarks are added after this document's own:
 * under one new bookmark called `name` when that is given, else at the top level.
 *
 * Not carried over: the source's tags (structure tree), article threads,
 * attached files, page labels, document scripts and XFA forms.
 */
export function appendDocument(doc: Doc, source: Doc, at: number, options: { bookmarks: boolean; name?: string }): number {
  checkGap(doc, at);
  if (source === doc) throw new Error("You cannot add a document to itself.");
  const count = source.countPages();
  if (!count) throw new Error("The file that you add has no pages.");
  const indices = Array.from({ length: count }, (_, i) => i);
  const copier = importPages(doc, source, indices, at);
  if (options.bookmarks) {
    let marks = copyMarks(source, copier, false);
    if (options.name) {
      const dest = doc.newArray();
      dest.push(doc.findPage(at));
      dest.push(doc.newName("Fit"));
      marks = [{ entries: [["Title", doc.newString(options.name)], ["Dest", dest]], open: false, children: marks }];
    }
    addToOutline(doc, marks);
  }
  return count;
}

// ---------------------------------------------------------------------------
// Moving annotations
// ---------------------------------------------------------------------------

/** x' = s*x + tx, y' = s*y + ty. */
interface Scaling {
  s: number;
  tx: number;
  ty: number;
}

/** Move and scale an annotation. Its appearance is fitted to its rectangle by every reader, so it follows. */
function transformAnnotation(doc: Doc, annot: Obj, { s, tx, ty }: Scaling) {
  const points = (list: Obj) => {
    if (!list.isArray()) return list;
    const array = doc.newArray();
    for (let i = 0; i < list.length; i++) array.push(list.get(i).asNumber() * s + (i % 2 ? ty : tx));
    return array;
  };
  const lengths = (list: Obj) => {
    const array = doc.newArray();
    for (let i = 0; i < list.length; i++) array.push(list.get(i).asNumber() * s);
    return array;
  };
  for (const key of ["Rect", "QuadPoints", "Vertices", "L", "CL"]) {
    if (annot.get(key).isArray()) annot.put(key, points(annot.get(key)));
  }
  const ink = annot.get("InkList");
  if (ink.isArray()) {
    const strokes = doc.newArray();
    for (let i = 0; i < ink.length; i++) strokes.push(points(ink.get(i)));
    annot.put("InkList", strokes);
  }
  if (s === 1) return;
  for (const key of ["RD", "CO"]) if (annot.get(key).isArray()) annot.put(key, lengths(annot.get(key)));
  for (const key of ["LL", "LLE", "LLO"]) if (annot.get(key).isNumber()) annot.put(key, annot.get(key).asNumber() * s);
  const border = annot.get("Border");
  if (border.isArray() && border.length >= 3) {
    const array = doc.newArray();
    for (let i = 0; i < border.length; i++) array.push(i < 3 ? border.get(i).asNumber() * s : border.get(i));
    annot.put("Border", array);
  }
  const style = annot.get("BS");
  if (style.isDictionary() && style.get("W").isNumber()) {
    // A style dictionary can be shared between annotations: change a copy.
    const copy = doc.newDictionary();
    style.forEach((value, key) => copy.put(key, value));
    copy.put("W", style.get("W").asNumber() * s);
    annot.put("BS", copy);
  }
  const da = annot.get("DA");
  if (da.isString()) {
    annot.put("DA", doc.newString(da.asString().replace(/([\d.]+)(\s+Tf)/g, (_, size: string, rest: string) => +(Number(size) * s).toFixed(3) + rest)));
  }
}

// ---------------------------------------------------------------------------
// Replacing
// ---------------------------------------------------------------------------

/**
 * Give pages `at` to `at + count - 1` the look of the source's pages from
 * `sourceFrom`: size, rotation, content and resources. The pages themselves
 * stay, so bookmarks and links that lead to them still do.
 *
 * As Acrobat does, the interactive things already on a page stay (links, form
 * fields and comments), at the same distance from the page's lower-left corner,
 * and comments on the incoming page are added to them. The incoming page's own
 * links and form fields are not taken. Comments that marked words of the old
 * text stay where they were, over whatever is there now.
 *
 * The old content remains in the file until it is rewritten in full.
 */
export function replacePages(doc: Doc, at: number, count: number, source: Doc, sourceFrom: number): void {
  checkRun(doc, at, count);
  checkRun(source, sourceFrom, count);
  if (source === doc) throw new Error("You cannot replace pages with pages of the same document.");
  const map = doc.newGraftMap();
  const copier = createCopier(doc, source, map);
  for (let k = 0; k < count; k++) {
    const from = source.findPage(sourceFrom + k);
    const to = doc.findPage(at + k);
    copier.made.set(from.asIndirect(), to);
    copier.byIndex.set(sourceFrom + k, to);
  }
  for (let k = 0; k < count; k++) {
    const from = source.findPage(sourceFrom + k);
    const to = doc.findPage(at + k);
    const before = frameOf(to).visible;
    copyContent(map, from, to);
    // These described the old content.
    for (const key of ["Thumb", "PieceInfo", "StructParents"]) to.delete(key);
    const after = frameOf(to).visible;
    const shift = { s: 1, tx: after[0] - before[0], ty: after[1] - before[1] };
    const list = to.get("Annots");
    if ((shift.tx || shift.ty) && list.isArray()) {
      for (let i = 0; i < list.length; i++) if (list.get(i).isDictionary()) transformAnnotation(doc, list.get(i), shift);
    }
    copyAnnotations(doc, map, copier, from, to, (subtype) => subtype !== "Link" && subtype !== "Widget");
  }
  copyLayers(doc, source, map);
}

// ---------------------------------------------------------------------------
// Boxes
// ---------------------------------------------------------------------------

// Edges are listed left, top, right, bottom. Turning a page a quarter clockwise
// shows its PDF left edge at the top, so the edge seen as number j is the PDF's
// number j - quarter.

/** The sheet's size and what is cropped from each edge, as the reader sees the page. */
export function pageBoxes(doc: Doc, page: number): PageBoxes {
  checkPages(doc, [page]);
  const { media, visible, quarter, unit } = frameOf(doc.findPage(page));
  const pdf = [visible[0] - media[0], media[3] - visible[3], media[2] - visible[2], visible[1] - media[1]];
  const [left, top, right, bottom] = [0, 1, 2, 3].map((j) => pdf[(j - quarter + 4) % 4] * unit);
  const [w, h] = [(media[2] - media[0]) * unit, (media[3] - media[1]) * unit];
  return { media: quarter % 2 ? { width: h, height: w } : { width: w, height: h }, crop: { left, top, right, bottom } };
}

/**
 * Show less of each page: `margins` are trimmed from the full sheet's edges as
 * the reader sees them, replacing any earlier crop. All zeros removes the crop.
 * Nothing on the page is changed or removed.
 */
export function cropPages(doc: Doc, pages: number[], margins: Margins): void {
  const view = [margins.left, margins.top, margins.right, margins.bottom];
  if (view.some((m) => !(m >= 0 && Number.isFinite(m)))) throw new Error("Margins cannot be negative.");
  const changes = checkPages(doc, pages).map((index) => {
    const page = doc.findPage(index);
    const { media, quarter, unit } = frameOf(page);
    const [left, top, right, bottom] = [0, 1, 2, 3].map((i) => view[(i + quarter) % 4] / unit);
    const box: Box = [media[0] + left, media[1] + bottom, media[2] - right, media[3] - top];
    if (!((box[2] - box[0]) * unit >= MIN_SIZE && (box[3] - box[1]) * unit >= MIN_SIZE)) {
      throw new Error(`These margins remove all of page ${index + 1}.`);
    }
    return { page, box };
  });
  const none = view.every((m) => m === 0);
  for (const { page, box } of changes) {
    if (none) setOwn(page, "CropBox", null, () => page.getInheritable("MediaBox"));
    else page.put("CropBox", box);
  }
}

/** A number as written in a content stream. */
const num = (n: number) => String(+n.toFixed(5));

/** A transformation as a content stream writes it: x' = a*x + c*y + e, y' = b*x + d*y + f. */
type Matrix = [a: number, b: number, c: number, d: number, e: number, f: number];

/**
 * Draw the page's content moved and scaled (or, with a matrix, turned), and
 * clipped to what was visible, so that cropped-away material does not come
 * back on the new sheet.
 */
function wrapContent(doc: Doc, page: Obj, clip: Box, move: Scaling | Matrix) {
  const contents = page.get("Contents");
  if (contents.isNull()) return;
  const streams = contents.isArray() ? Array.from({ length: contents.length }, (_, i) => contents.get(i)) : [contents];
  const [x0, y0, x1, y1] = clip;
  const matrix: Matrix = Array.isArray(move) ? move : [move.s, 0, 0, move.s, move.tx, move.ty];
  const place = `q ${matrix.map(num).join(" ")} cm ${num(x0)} ${num(y0)} ${num(x1 - x0)} ${num(y1 - y0)} re W n`;
  const resources = page.getInheritable("Resources");
  // More than a move: a change of size or of angle.
  const shaped = matrix[0] !== 1 || matrix[1] !== 0 || matrix[2] !== 0 || matrix[3] !== 1;
  if (shaped && !get(resources, "Pattern").isNull()) {
    // Patterns are placed relative to the stream they are used in, not the
    // current transformation: only a form XObject scales them with the rest.
    const text = streams.map((stream) => (stream.isStream() ? stream.readStream().asUint8Array().slice() : new Uint8Array()));
    const joined = new Uint8Array(text.reduce((n, part) => n + part.length + 1, 0));
    let offset = 0;
    for (const part of text) {
      joined.set(part, offset);
      joined[(offset += part.length)] = 10;
      offset++;
    }
    const form = doc.addStream(joined, { Type: doc.newName("XObject"), Subtype: doc.newName("Form"), BBox: [x0, y0, x1, y1], Resources: resources });
    page.put("Resources", { XObject: { Page: form } });
    page.put("Contents", doc.addStream(`${place} /Page Do Q\n`, {}));
    return;
  }
  // Spare saved states: content with a stray Q would otherwise undo the placing.
  const array = doc.newArray();
  array.push(doc.addStream(`${place} q q\n`, {}));
  for (const stream of streams) array.push(stream);
  array.push(doc.addStream("\nQ Q Q\n", {}));
  page.put("Contents", array);
}

/** Re-aim destinations that give a spot on a resized page: those in bookmarks, named ones, and links on the resized pages. */
function moveDestinations(doc: Doc, moved: Map<number, Scaling>) {
  const done = new Set<number>();
  /** Looking at an object a second time would move it twice, or loop. */
  const first = (object: Obj) => {
    if (!object.isIndirect()) return true;
    if (done.has(object.asIndirect())) return false;
    done.add(object.asIndirect());
    return true;
  };
  const visit = (value: Obj) => {
    if (value.isDictionary()) value = value.get("D");
    if (!value.isArray() || value.length < 3 || !value.get(0).isIndirect() || !value.get(1).isName() || !first(value)) return;
    const move = moved.get(value.get(0).asIndirect());
    if (!move) return;
    const kind = value.get(1).asName();
    const xy =
      kind === "XYZ" ? "xy" : kind === "FitH" || kind === "FitBH" ? "y" : kind === "FitV" || kind === "FitBV" ? "x" : kind === "FitR" ? "xyxy" : "";
    for (let i = 0; i < xy.length && i + 2 < value.length; i++) {
      const n = value.get(i + 2);
      if (n.isNumber()) value.put(i + 2, n.asNumber() * move.s + (xy[i] === "x" ? move.tx : move.ty));
    }
  };
  const item = (object: Obj) => {
    visit(object.get("Dest"));
    visit(get(object.get("A"), "D"));
  };
  const outlines = (node: Obj, depth: number) => {
    while (depth < MAX_DEPTH && node.isDictionary() && first(node)) {
      item(node);
      outlines(node.get("First"), depth + 1);
      node = node.get("Next");
    }
  };
  const tree = (node: Obj, depth: number) => {
    if (depth > MAX_DEPTH || !node.isDictionary() || !first(node)) return;
    const pairs = node.get("Names");
    for (let i = 1; i < pairs.length; i += 2) visit(pairs.get(i));
    const kids = node.get("Kids");
    for (let i = 0; i < kids.length; i++) tree(kids.get(i), depth + 1);
  };
  const root = catalog(doc);
  outlines(get(root.get("Outlines"), "First"), 0);
  tree(get(root.get("Names"), "Dests"), 0);
  const named = root.get("Dests");
  if (named.isDictionary()) named.forEach((value) => visit(value));
  for (const number of moved.keys()) {
    const annots = doc.newIndirect(number).get("Annots");
    for (let i = 0; i < annots.length; i++) if (annots.get(i).isDictionary()) item(annots.get(i));
  }
}

/**
 * Put pages on sheets of a new size, given as the reader sees them. Any crop is
 * made permanent in the sense that the new sheet is the whole visible page.
 *
 * With `scaleContent`, what was visible is scaled to fit, keeping its
 * proportions, and centred; annotations and links move with it. Without, the
 * sheet grows or shrinks around it, holding the middle or the top-left corner.
 */
export function resizePages(
  doc: Doc,
  pages: number[],
  size: PageSize,
  options: { scaleContent: boolean; anchor: "center" | "top-left" },
): void {
  checkSize(size);
  const targets = checkPages(doc, pages);
  const moved = new Map<number, Scaling>();
  const annotsDone = new Set<number>();
  for (const index of targets) {
    const page = doc.findPage(index);
    const { media, visible, quarter, unit } = frameOf(page);
    const [x0, y0, x1, y1] = visible;
    const width = (quarter % 2 ? size.height : size.width) / unit;
    const height = (quarter % 2 ? size.width : size.height) / unit;
    const cropped = visible.some((v, i) => v !== media[i]);
    let box: Box;
    if (options.scaleContent) {
      const s = Math.min(width / (x1 - x0), height / (y1 - y0));
      const move = { s, tx: (width - s * (x1 - x0)) / 2 - s * x0, ty: (height - s * (y1 - y0)) / 2 - s * y0 };
      box = [0, 0, width, height];
      wrapContent(doc, page, visible, move);
      const list = page.get("Annots");
      for (let i = 0; i < list.length; i++) {
        const annot = list.get(i);
        if (!annot.isDictionary() || (annot.isIndirect() && annotsDone.has(annot.asIndirect()))) continue;
        if (annot.isIndirect()) annotsDone.add(annot.asIndirect());
        transformAnnotation(doc, annot, move);
      }
      moved.set(page.asIndirect(), move);
    } else {
      if (options.anchor === "center") {
        const [cx, cy] = [(x0 + x1) / 2, (y0 + y1) / 2];
        box = [cx - width / 2, cy - height / 2, cx + width / 2, cy + height / 2];
      } else {
        // The corner shown at the top-left, and which way the sheet lies from it.
        const [x, y, dx, dy] = [[x0, y1, 1, -1], [x0, y0, 1, 1], [x1, y0, -1, 1], [x1, y1, -1, -1]][quarter];
        box = [Math.min(x, x + dx * width), Math.min(y, y + dy * height), Math.max(x, x + dx * width), Math.max(y, y + dy * height)];
      }
      if (cropped) wrapContent(doc, page, visible, { s: 1, tx: 0, ty: 0 });
    }
    page.put("MediaBox", box);
    setOwn(page, "CropBox", null, () => box);
    for (const key of ["BleedBox", "TrimBox", "ArtBox"]) page.delete(key);
  }
  if (moved.size) moveDestinations(doc, moved);
}

// ---------------------------------------------------------------------------
// Straightening
// ---------------------------------------------------------------------------

const corners = ([x0, y0, x1, y1]: Box): [number, number][] => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const around = (points: [number, number][]): Box => [
  Math.min(...points.map((p) => p[0])),
  Math.min(...points.map((p) => p[1])),
  Math.max(...points.map((p) => p[0])),
  Math.max(...points.map((p) => p[1])),
];
const through = ([a, b, c, d, e, f]: Matrix, [x, y]: [number, number]): [number, number] => [a * x + c * y + e, b * x + d * y + f];
/** First `m`, then `n`. */
const joined = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
];
const matrixOf = (value: Obj): Matrix => (value.isArray() && value.length >= 6 ? (numbers(value).slice(0, 6) as Matrix) : [1, 0, 0, 1, 0, 0]);

/** The appearance an annotation shows now: its normal one, in the state it is in. */
function shownAppearance(annot: Obj): Obj | null {
  const normal = get(annot.get("AP"), "N");
  if (normal.isStream()) return normal;
  if (!normal.isDictionary()) return null;
  const state = annot.get("AS");
  const named = state.isName() ? normal.get(state.asName()) : null;
  if (named?.isStream()) return named;
  let first: Obj | null = null;
  normal.forEach((value) => {
    if (!first && value.isStream()) first = value;
  });
  return first;
}

/**
 * Turn an annotation with the page content, where `turn` is the turn of the
 * page and `spin` the same turn about the origin. Points (of a highlight, a
 * line, a drawing) turn one by one. The appearance turns through its matrix,
 * and the rectangle becomes the box around the turned appearance, which is how
 * a reader fits one to the other (ISO 32000-1, 12.5.5). With no appearance,
 * the rectangle keeps its size and its center follows the turn.
 * `copies` holds the appearances already turned in this run, by object number.
 */
function turnAnnotation(doc: Doc, annot: Obj, turn: Matrix, spin: Matrix, copies: Map<string, Obj>) {
  const points = (list: Obj) => {
    const array = doc.newArray();
    for (let i = 0; i + 1 < list.length; i += 2) for (const v of through(turn, [list.get(i).asNumber(), list.get(i + 1).asNumber()])) array.push(+v.toFixed(4));
    return array;
  };
  for (const key of ["QuadPoints", "Vertices", "L", "CL"]) if (annot.get(key).isArray()) annot.put(key, points(annot.get(key)));
  const ink = annot.get("InkList");
  if (ink.isArray()) {
    const strokes = doc.newArray();
    for (let i = 0; i < ink.length; i++) strokes.push(ink.get(i).isArray() ? points(ink.get(i)) : ink.get(i));
    annot.put("InkList", strokes);
  }

  const rect = boxOf(annot, "Rect") ?? (annot.get("Rect").isArray() && annot.get("Rect").length >= 4 ? (numbers(annot.get("Rect")).slice(0, 4) as Box) : null);
  const shownNow = shownAppearance(annot);
  if (rect) {
    let box: Box;
    const form = shownNow && boxOf(shownNow, "BBox");
    if (form) {
      // Where the appearance is drawn now: its box through its matrix, fitted to the rectangle.
      const drawn = corners(form).map((p) => through(matrixOf(shownNow.get("Matrix")), p));
      const [bx0, by0, bx1, by1] = around(drawn);
      const [sx, sy] = [bx1 > bx0 ? (rect[2] - rect[0]) / (bx1 - bx0) : 1, by1 > by0 ? (rect[3] - rect[1]) / (by1 - by0) : 1];
      box = around(drawn.map(([x, y]) => through(turn, [rect[0] + (x - bx0) * sx, rect[1] + (y - by0) * sy])));
    } else {
      const [cx, cy] = through(turn, [(rect[0] + rect[2]) / 2, (rect[1] + rect[3]) / 2]);
      const [w, h] = [rect[2] - rect[0], rect[3] - rect[1]];
      box = [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2];
    }
    annot.put("Rect", box.map((v) => +v.toFixed(4)));
  }

  /** A copy of an appearance with the turn in its matrix: another annotation, on a page that does not turn, can show the same one. */
  const turned = (stream: Obj): Obj => {
    const key = stream.isIndirect() ? `${stream.asIndirect()} ${spin.join(" ")}` : "";
    const made = copies.get(key);
    if (made) return made;
    const dict = doc.newDictionary();
    stream.forEach((value, name) => name !== "Length" && dict.put(String(name), value));
    dict.put("Matrix", joined(matrixOf(stream.get("Matrix")), spin).map((v) => +v.toFixed(6)));
    const copy = doc.addRawStream(stream.readRawStream(), dict);
    if (key) copies.set(key, copy);
    return copy;
  };
  const appearances = annot.get("AP");
  if (!appearances.isDictionary()) return;
  const next = doc.newDictionary();
  appearances.forEach((value, name) => {
    if (value.isStream()) return next.put(String(name), turned(value));
    if (!value.isDictionary()) return next.put(String(name), value);
    const states = doc.newDictionary();
    value.forEach((state, stateName) => states.put(String(stateName), state.isStream() ? turned(state) : state));
    next.put(String(name), states);
  });
  annot.put("AP", next);
}

/**
 * Remove the tilt of scanned pages: turn all that is on each page about the
 * middle of what is visible, counterclockwise by the page's tilt as the reader
 * sees it. Only a transformation is written around the content: no image is
 * decoded or compressed again, and text that cannot be seen turns with the
 * image it belongs to. The sheet stays as it is, so the corners of the turned
 * content leave the sheet and blank wedges come in. Comments and form fields
 * turn with the content.
 */
export function straightenPages(doc: Doc, tilts: { page: number; degrees: number }[]): void {
  const targets = checkPages(doc, tilts.map((t) => t.page));
  if (targets.length !== tilts.length) throw new Error("The list must name each page one time.");
  if (tilts.some((t) => !Number.isFinite(t.degrees) || Math.abs(t.degrees) > 45)) throw new Error("The angle must be from -45 to 45 degrees.");
  const annotsDone = new Set<number>();
  const copies = new Map<string, Obj>();
  for (const { page: index, degrees } of tilts) {
    if (!degrees) continue;
    const page = doc.findPage(index);
    const [x0, y0, x1, y1] = frameOf(page).visible;
    const [cx, cy] = [(x0 + x1) / 2, (y0 + y1) / 2];
    // Counterclockwise is the same way in the page's own space and on the screen, whatever /Rotate says: a rotation does not mirror.
    const [cos, sin] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
    const spin: Matrix = [cos, sin, -sin, cos, 0, 0];
    const turn: Matrix = [cos, sin, -sin, cos, cx - cos * cx + sin * cy, cy - sin * cx - cos * cy];
    wrapContent(doc, page, [x0, y0, x1, y1], turn);
    const list = page.get("Annots");
    for (let i = 0; i < list.length; i++) {
      const annot = list.get(i);
      if (!annot.isDictionary() || (annot.isIndirect() && annotsDone.has(annot.asIndirect()))) continue;
      if (annot.isIndirect()) annotsDone.add(annot.asIndirect());
      turnAnnotation(doc, annot, turn, spin, copies);
    }
  }
}

// ---------------------------------------------------------------------------
// Page labels
// ---------------------------------------------------------------------------

const STYLES: Record<string, LabelRange["style"]> = { D: "decimal", r: "roman", R: "ROMAN", a: "letters", A: "LETTERS" };
const DEFAULT_RANGE: LabelRange = { from: 0, style: "decimal", prefix: "", start: 1 };

/** How pages are numbered, in page order, starting with a range at page 0. */
export function labelRanges(doc: Doc): LabelRange[] {
  const found = new Map<number, LabelRange>();
  const seen = new Set<number>();
  const walk = (node: Obj, depth: number) => {
    if (depth > MAX_DEPTH || !node.isDictionary()) return;
    if (node.isIndirect()) {
      if (seen.has(node.asIndirect())) return;
      seen.add(node.asIndirect());
    }
    const nums = node.get("Nums");
    for (let i = 0; i + 1 < nums.length; i += 2) {
      const from = nums.get(i).isNumber() ? nums.get(i).asNumber() : -1;
      const label = nums.get(i + 1);
      if (!Number.isInteger(from) || from < 0 || !label.isDictionary()) continue;
      const style = label.get("S");
      const prefix = label.get("P");
      const start = label.get("St");
      found.set(from, {
        from,
        style: (style.isName() && STYLES[style.asName()]) || "none",
        prefix: prefix.isString() ? prefix.asString() : "",
        start: start.isNumber() && start.asNumber() >= 1 ? Math.floor(start.asNumber()) : 1,
      });
    }
    const kids = node.get("Kids");
    for (let i = 0; i < kids.length; i++) walk(kids.get(i), depth + 1);
  };
  walk(catalog(doc).get("PageLabels"), 0);
  if (!found.has(0)) found.set(0, { ...DEFAULT_RANGE });
  return [...found.values()].sort((a, b) => a.from - b.from);
}

/** Set how pages are numbered. Pages before the first range are numbered 1, 2, 3; an empty list removes all labels. */
export function setLabelRanges(doc: Doc, ranges: LabelRange[]): void {
  const count = doc.countPages();
  const codes = new Map(Object.entries(STYLES).map(([code, style]) => [style, code]));
  const froms = new Set<number>();
  for (const range of ranges) {
    if (!Number.isInteger(range.from) || range.from < 0 || range.from >= count) throw new Error("The page number is out of range.");
    if (froms.has(range.from)) throw new Error("Two numbering ranges start on the same page.");
    froms.add(range.from);
    if (range.style !== "none" && !codes.has(range.style)) throw new Error("The numbering style is not known.");
    if (!Number.isInteger(range.start) || range.start < 1 || range.start > 1e9) throw new Error("The start number must be 1 or more.");
    if (typeof range.prefix !== "string") throw new Error("A prefix must be text.");
  }
  const sorted = [...ranges].sort((a, b) => a.from - b.from);
  if (sorted.length && sorted[0].from !== 0) sorted.unshift(DEFAULT_RANGE);
  const plain = (r: LabelRange) => r.style === "decimal" && !r.prefix && r.start === 1;
  const root = catalog(doc);
  if (!sorted.length || (sorted.length === 1 && plain(sorted[0]))) {
    root.delete("PageLabels");
    return;
  }
  const nums = doc.newArray();
  for (const range of sorted) {
    const label = doc.newDictionary();
    if (range.style !== "none") label.put("S", doc.newName(codes.get(range.style)!));
    if (range.prefix) label.put("P", doc.newString(range.prefix));
    if (range.start !== 1) label.put("St", range.start);
    nums.push(range.from);
    nums.push(label);
  }
  root.put("PageLabels", { Nums: nums });
}

const ROMAN: [number, string][] = [
  [1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"],
  [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"],
];

/** What page `page` is called under the given ranges. */
export function pageLabel(ranges: LabelRange[], page: number): string {
  let range = DEFAULT_RANGE;
  let best = -1;
  for (const r of ranges) if (r.from <= page && r.from > best) [range, best] = [r, r.from];
  let n = range.start + page - range.from;
  let text = String(n);
  if (range.style === "none") text = "";
  // Numbers too large to write this way (only in a damaged file) stay decimal.
  else if ((range.style === "roman" || range.style === "ROMAN") && n <= 100_000) {
    text = "";
    for (const [value, letters] of ROMAN) for (; n >= value; n -= value) text += letters;
  } else if ((range.style === "letters" || range.style === "LETTERS") && n <= 26_000) {
    text = String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.floor((n - 1) / 26) + 1);
  }
  return range.prefix + (range.style === "ROMAN" || range.style === "LETTERS" ? text.toUpperCase() : text);
}

/** The labels of `count` pages from page `from`, or of as many as there are. */
export function pageLabels(doc: Doc, from: number, count: number): string[] {
  checkPages(doc, [from]);
  if (!Number.isInteger(count) || count < 0) throw new Error("The number of pages cannot be negative.");
  const ranges = labelRanges(doc);
  return Array.from({ length: Math.min(count, doc.countPages() - from) }, (_, i) => pageLabel(ranges, from + i));
}

// ---------------------------------------------------------------------------
// Splitting
// ---------------------------------------------------------------------------

/** A title as a file name: no characters that Windows or others refuse, at most 80 long. */
function fileName(title: string): string {
  let name = title.replace(/[\\/:*?"<>|\p{Cc}]+/gu, " ").replace(/\s+/g, " ").trim();
  // Cut by whole characters, and leave no dot or space at the end.
  name = Array.from(name).slice(0, 80).join("").replace(/[. ]+$/, "");
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = "_" + name.slice(0, 79);
  return name || "Part";
}

/** Number the names that repeat, comparing without case as file systems often do. */
function distinct(parts: SplitPart[]): SplitPart[] {
  const used = new Set<string>();
  const next = new Map<string, number>();
  return parts.map((part) => {
    let name = part.name;
    const key = name.toLowerCase();
    let n = next.get(key) ?? 2;
    while (used.has(name.toLowerCase())) {
      const suffix = ` ${n++}`;
      name = Array.from(part.name).slice(0, 80 - suffix.length).join("").trimEnd() + suffix;
    }
    next.set(key, n);
    used.add(name.toLowerCase());
    return { ...part, name };
  });
}

/** Bytes a stream costs beyond its data and dictionary: its number, keywords and cross-reference entry. */
const STREAM_OVERHEAD = 45;
/**
 * Other objects are packed together into compressed object streams on saving:
 * each costs about this much, plus this fraction of its written length.
 * Measured on the benchmark files.
 */
const PACKED_OVERHEAD = 4;
const PACKED = 0.2;
/** What a file holds besides its pages' objects. */
const FILE_OVERHEAD = 600;

/**
 * Estimates what objects take up in a saved file. An object's size and what it
 * refers to are worked out once, however many pages use it, and stream data is
 * never read.
 */
function createSizer(doc: Doc) {
  const known = new Map<number, { bytes: number; refs: number[] }>();

  function measure(object: Obj, refs: number[]) {
    const stack: [Obj, number][] = [[object, 0]];
    while (stack.length) {
      const [value, depth] = stack.pop()!;
      if (depth > MAX_DEPTH) continue;
      const visit = (entry: Obj, key: string | number) => {
        // These lead back up, or across to other pages.
        if (key === "Parent" || key === "P" || key === "Dest" || key === "A" || key === "IRT") return;
        if (entry.isIndirect()) refs.push(entry.asIndirect());
        else if (entry.isArray() || entry.isDictionary()) stack.push([entry, depth + 1]);
      };
      if (value.isArray()) for (let i = 0; i < value.length; i++) visit(value.get(i), i);
      else if (value.isDictionary()) value.forEach(visit);
    }
  }

  function entry(number: number) {
    let found = known.get(number);
    if (found) return found;
    const reference = doc.newIndirect(number);
    const object = reference.resolve();
    const type = object.isDictionary() && object.get("Type").isName() ? object.get("Type").asName() : "";
    if (object.isNull() || type === "Page" || type === "Pages") {
      found = { bytes: 0, refs: [] };
    } else {
      const refs: number[] = [];
      measure(object, refs);
      const written = object.toString(true, true).length;
      const length = reference.isStream() ? reference.get("Length") : null;
      const bytes = length?.isNumber() ? STREAM_OVERHEAD + length.asNumber() + written : PACKED_OVERHEAD + written * PACKED;
      found = { bytes, refs };
    }
    known.set(number, found);
    return found;
  }

  /** The bytes page `index` adds to a file that already holds the objects in `held`, and which objects it adds. */
  return function page(index: number, held: Set<number>): { bytes: number; added: Set<number> } {
    const object = doc.findPage(index);
    const added = new Set<number>();
    const queue: number[] = [];
    measure(object, queue);
    const resources = object.getInheritable("Resources");
    if (object.get("Resources").isNull() && !resources.isNull()) {
      if (resources.isIndirect()) queue.push(resources.asIndirect());
      else measure(resources, queue);
    }
    let bytes = PACKED_OVERHEAD + object.toString(true, true).length * PACKED;
    while (queue.length) {
      const number = queue.pop()!;
      if (held.has(number) || added.has(number)) continue;
      added.add(number);
      const found = entry(number);
      bytes += found.bytes;
      for (const ref of found.refs) queue.push(ref);
    }
    return { bytes, added };
  };
}

/** Which pages would go into which file, and what each file would be called (without extension). */
export function splitPlan(doc: Doc, by: SplitBy): SplitPart[] {
  const count = doc.countPages();
  const title = doc.getMetaData("info:Title");
  const base = title ? fileName(title) : "Part";
  const numbered = (starts: number[]) =>
    distinct(
      starts.map((from, i) => ({
        from,
        count: (starts[i + 1] ?? count) - from,
        // Room is left for the number.
        name: `${Array.from(base).slice(0, 72).join("")} ${i + 1}`,
      })),
    );

  if (by.kind === "count") {
    if (!Number.isInteger(by.pages) || by.pages < 1) throw new Error("Each file must have 1 page or more.");
    return numbered(Array.from({ length: Math.ceil(count / by.pages) }, (_, i) => i * by.pages));
  }

  if (by.kind === "bookmarks") {
    if (!Number.isInteger(by.level) || by.level < 1) throw new Error("The bookmark level must be 1 or more.");
    const titles = new Map<number, string>();
    const walk = (nodes: ReturnType<typeof outline>, depth: number) => {
      if (depth > by.level) return;
      for (const node of nodes) {
        if (node.page !== null && !titles.has(node.page)) titles.set(node.page, node.title);
        walk(node.children, depth + 1);
      }
    };
    walk(outline(doc), 1);
    if (!titles.size) throw new Error("No bookmark at that level goes to a page.");
    const starts = [...new Set([0, ...titles.keys()])].sort((a, b) => a - b);
    return distinct(
      starts.map((from, i) => ({
        from,
        count: (starts[i + 1] ?? count) - from,
        name: titles.has(from) ? fileName(titles.get(from)!) : base,
      })),
    );
  }

  if (!(by.bytes >= 1)) throw new Error("The size of each file must be 1 byte or more.");
  const sizeOf = createSizer(doc);
  const starts = [0];
  let held = new Set<number>();
  let total = FILE_OVERHEAD;
  for (let i = 0; i < count; i++) {
    let page = sizeOf(i, held);
    if (i > starts[starts.length - 1] && total + page.bytes > by.bytes) {
      starts.push(i);
      held = new Set();
      total = FILE_OVERHEAD;
      page = sizeOf(i, held);
    }
    total += page.bytes;
    for (const number of page.added) held.add(number);
  }
  return numbered(starts);
}

/**
 * The file for one part of a split: its pages with their annotations, links
 * among them, form fields, the bookmarks that lead into them, their page
 * labels and the document's properties. The open document is not changed.
 */
export function extractPart(doc: Doc, part: SplitPart): Uint8Array {
  checkRun(doc, part.from, part.count);
  // The same class as the open document, so that this module needs no mupdf of its own.
  const out = new (doc.constructor as typeof MuPDF.PDFDocument)();
  try {
    const indices = Array.from({ length: part.count }, (_, i) => part.from + i);
    const copier = importPages(out, doc, indices, 0);
    addToOutline(out, copyMarks(doc, copier, true));

    const ranges = labelRanges(doc);
    if (catalog(doc).get("PageLabels").isDictionary()) {
      const within = ranges.filter((r) => r.from > part.from && r.from < part.from + part.count);
      const first = ranges.filter((r) => r.from <= part.from).pop()!;
      setLabelRanges(out, [
        { ...first, from: 0, start: first.start + part.from - first.from },
        ...within.map((r) => ({ ...r, from: r.from - part.from })),
      ]);
    }
    for (const key of ["Title", "Author", "Subject", "Keywords"]) {
      const value = doc.getMetaData("info:" + key);
      if (value) out.setMetaData("info:" + key, value);
    }
    const buffer = out.saveToBuffer(SAVE_OPTIONS);
    const bytes = buffer.asUint8Array().slice();
    buffer.destroy();
    return bytes;
  } finally {
    out.destroy();
  }
}
