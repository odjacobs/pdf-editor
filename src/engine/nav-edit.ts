/// Editing bookmarks and the links on pages. Reading them is in navigation.ts;
/// what is listed here matches it one for one.
///
/// Every function checks what it was asked before it changes anything, so one
/// that throws has left the document as it was. Journalling (undo steps) is the
/// caller's business.
import type * as MuPDF from "mupdf";
import type { BookmarkPatch, BookmarkPath, EditableLink, LinkTarget } from "./edit-types";
import { links } from "./navigation";
import type { Rect } from "./types";

/** As far as navigation.ts reads an outline; more than this could not be listed again. */
const MAX_DEPTH = 64;
const MAX_OUTLINE_ITEMS = 20_000;

const STALE_LINK = "The page changed. Select the link again.";

function checkPage(doc: MuPDF.PDFDocument, page: number): void {
  if (!Number.isInteger(page) || page < 0 || page >= doc.countPages()) throw new Error(`Page ${page} is out of range`);
}

const round = (v: number) => Math.round(v * 10_000) / 10_000;

/** Page space to the page's own PDF coordinates: the reverse of MuPDF's page transform. */
function fromPageSpace(doc: MuPDF.PDFDocument, pageIndex: number) {
  const page = doc.loadPage(pageIndex);
  const [a, b, c, d, e, f] = page.getTransform();
  page.destroy();
  const det = a * d - b * c;
  return (u: number, v: number): [number, number] => [
    round((d * (u - e) - c * (v - f)) / det),
    round((a * (v - f) - b * (u - e)) / det),
  ];
}

/** Web and mail addresses only; the result is plain ASCII, as a URI action needs. */
function checkAddress(uri: string): string {
  const address = uri.trim();
  if (!/^(?:https?:\/\/[^/?#]|mailto:.)/i.test(address) || /\p{Cc}/u.test(address)) {
    throw new Error("A link can open only web and mail addresses.");
  }
  try {
    // Spaces and letters outside ASCII are percent-encoded; what is already encoded stays.
    return address.replace(/[^\x21-\x7e]+/g, (run) => encodeURIComponent(run));
  } catch {
    throw new Error("A link can open only web and mail addresses.");
  }
}

/** The entry that makes an annotation or bookmark lead to `target`: its /Dest or its /A. */
function targetEntry(doc: MuPDF.PDFDocument, target: LinkTarget): { key: "Dest" | "A"; value: MuPDF.PDFObject } {
  const { page, at, uri } = target;
  if (page !== null && uri !== null) throw new Error("A link can go to a page or to an address. It cannot go to both.");
  if (uri !== null) {
    const action = doc.newDictionary();
    action.put("S", doc.newName("URI"));
    action.put("URI", doc.newString(checkAddress(uri)));
    return { key: "A", value: action };
  }
  if (page === null) throw new Error("Select a page or an address for the link.");
  checkPage(doc, page);
  const dest = doc.newArray();
  dest.push(doc.findPage(page));
  if (at === null) dest.push(doc.newName("Fit"));
  else {
    if (!at.every(Number.isFinite)) throw new Error("That position is not on the page.");
    const [left, top] = fromPageSpace(doc, page)(at[0], at[1]);
    dest.push(doc.newName("XYZ"));
    dest.push(left);
    dest.push(top);
    dest.push(doc.newNull());
  }
  return { key: "Dest", value: dest };
}

function setTarget(object: MuPDF.PDFObject, entry: ReturnType<typeof targetEntry>): void {
  // The other of the two, and a structure destination, would lead elsewhere.
  for (const key of ["Dest", "A", "SE"]) if (key !== entry.key && !object.get(key).isNull()) object.delete(key);
  object.put(entry.key, entry.value);
}

// Links

function pdfRect(doc: MuPDF.PDFDocument, page: number, bounds: Rect): Rect {
  const [left, top, right, bottom] = bounds;
  if (!bounds.every(Number.isFinite) || left === right || top === bottom) throw new Error("The link must have an area on the page.");
  const convert = fromPageSpace(doc, page);
  const [ax, ay] = convert(left, top);
  const [bx, by] = convert(right, bottom);
  return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
}

/** The page's links as navigation.links() gives them, each with its place in that list. */
export function editableLinks(doc: MuPDF.PDFDocument, page: number): EditableLink[] {
  return links(doc, page).map((link, id) => ({ id, ...link }));
}

/**
 * Whether links() lists this annotation of the page. It is asked about a page
 * that has no other annotation, so that what counts as a link is decided there
 * and only there.
 */
function isListed(doc: MuPDF.PDFDocument, pageIndex: number, annot: MuPDF.PDFObject): boolean {
  const page = doc.findPage(pageIndex);
  const only = { isArray: () => true, length: 1, get: () => annot };
  const alone = {
    get: (key: string) => (key === "Annots" ? only : page.get(key)),
    getInheritable: (key: string) => page.getInheritable(key),
  };
  const view = {
    countPages: () => doc.countPages(),
    getTrailer: () => doc.getTrailer(),
    findPage: (i: number) => (i === pageIndex ? alone : doc.findPage(i)),
  };
  return links(view as unknown as MuPDF.PDFDocument, pageIndex).length === 1;
}

/** Where a listed link sits in the page's /Annots, after checking it is still the one that was listed. */
function findLink(doc: MuPDF.PDFDocument, page: number, link: EditableLink) {
  const now = links(doc, page)[link.id];
  if (!now || now.bounds.some((v, i) => Math.abs(v - link.bounds[i]) > 0.01)) throw new Error(STALE_LINK);
  const annots = doc.findPage(page).get("Annots");
  let id = 0;
  for (let index = 0; index < annots.length; index++) {
    const annot = annots.get(index);
    if (annot.isNull() || !isListed(doc, page, annot)) continue;
    if (id++ === link.id) return { annots, index, annot };
  }
  throw new Error(STALE_LINK);
}

export function addLink(doc: MuPDF.PDFDocument, page: number, bounds: Rect, target: LinkTarget): void {
  checkPage(doc, page);
  const rect = pdfRect(doc, page, bounds);
  const entry = targetEntry(doc, target);
  const annot = doc.newDictionary();
  annot.put("Type", doc.newName("Annot"));
  annot.put("Subtype", doc.newName("Link"));
  annot.put("Rect", rect);
  annot.put("Border", [0, 0, 0]);
  setTarget(annot, entry);
  const object = doc.findPage(page);
  if (!object.get("Annots").isArray()) object.put("Annots", doc.newArray());
  object.get("Annots").push(doc.addObject(annot));
}

export function updateLink(doc: MuPDF.PDFDocument, page: number, link: EditableLink, patch: { bounds?: Rect; target?: LinkTarget }): void {
  const { annot } = findLink(doc, page, link);
  const rect = patch.bounds && pdfRect(doc, page, patch.bounds);
  const entry = patch.target && targetEntry(doc, patch.target);
  if (rect) {
    annot.put("Rect", rect);
    // These would keep the click area where it was.
    if (!annot.get("QuadPoints").isNull()) annot.delete("QuadPoints");
  }
  if (entry) setTarget(annot, entry);
}

export function deleteLink(doc: MuPDF.PDFDocument, page: number, link: EditableLink): void {
  const { annots, index } = findLink(doc, page, link);
  annots.delete(index);
}

// Bookmarks
//
// The outline is read into a plain tree, the tree is changed, and every link
// and count is then written from it (only where it differs from the file).

interface Item {
  object: MuPDF.PDFObject;
  open: boolean;
  children: Item[];
}

/** The outline as navigation.outline() lists it. `top.object` is the /Outlines dictionary, which may be missing. */
function readTree(doc: MuPDF.PDFDocument) {
  const outlines = doc.getTrailer().get("Root", "Outlines");
  const top: Item = { object: outlines, open: true, children: [] };
  const seen = new Set<number>();
  let count = 0;

  function siblings(item: MuPDF.PDFObject, depth: number): Item[] {
    const items: Item[] = [];
    while (item.isDictionary()) {
      // Meeting an item twice means the chain loops: it is cut there.
      if (item.isIndirect()) {
        if (seen.has(item.asIndirect())) break;
        seen.add(item.asIndirect());
      }
      // Writing back a tree that was not all read would lose the rest.
      if (depth >= MAX_DEPTH || count >= MAX_OUTLINE_ITEMS) throw new Error("This file has too many bookmarks. The program cannot edit them.");
      count++;
      const open = item.get("Count");
      items.push({
        object: item,
        open: open.isNumber() && open.asNumber() > 0,
        children: siblings(item.get("First"), depth + 1),
      });
      item = item.get("Next");
    }
    return items;
  }

  if (outlines.isDictionary()) {
    if (outlines.isIndirect()) seen.add(outlines.asIndirect());
    top.children = siblings(outlines.get("First"), 0);
  }
  return { top, count };
}

function itemAt(top: Item, path: BookmarkPath): Item {
  let item = top;
  for (const index of path) {
    const child = item.children[index];
    if (!child) throw new Error("The program cannot find that bookmark.");
    item = child;
  }
  return item;
}

/** The bookmark at `path`, which must name one, and the item it is under. */
function locate(top: Item, path: BookmarkPath) {
  if (!path.length) throw new Error("The program cannot find that bookmark.");
  const item = itemAt(top, path);
  return { item, parent: itemAt(top, path.slice(0, -1)) };
}

function insert(parent: Item, index: number, item: Item): void {
  // A bookmark given its first child shows it.
  if (!parent.children.length) parent.open = true;
  parent.children.splice(Math.min(Math.max(index, 0), parent.children.length), 0, item);
}

function checkIndex(index: number): void {
  if (!Number.isInteger(index)) throw new Error("That is not a position in the bookmarks.");
}

/** How many levels a bookmark and those under it take up. */
const height = (item: Item): number => item.children.reduce((most, child) => Math.max(most, height(child) + 1), 1);

/** How many items show under this one when it is open. */
const visible = (item: Item): number => item.children.reduce((sum, child) => sum + 1 + (child.open ? visible(child) : 0), 0);

/** Set, or with null remove, an entry that is a number or a reference, leaving alone what is already right. */
function set(object: MuPDF.PDFObject, key: string, value: MuPDF.PDFObject | number | null): void {
  const now = object.get(key);
  if (value === null) {
    if (!now.isNull()) object.delete(key);
  } else if (typeof value === "number") {
    if (!now.isNumber() || now.asNumber() !== value) object.put(key, value);
  } else if (!now.isIndirect() || now.asIndirect() !== value.asIndirect()) object.put(key, value);
}

function writeTree(doc: MuPDF.PDFDocument, top: Item): void {
  const root = doc.getTrailer().get("Root");
  // Items point at each other, so each has to be an object of its own.
  if (!top.object.isIndirect()) {
    top.object = doc.addObject(top.object);
    root.put("Outlines", top.object);
  }
  (function own(item: Item) {
    for (const child of item.children) {
      if (!child.object.isIndirect()) child.object = doc.addObject(child.object);
      own(child);
    }
  })(top);
  (function link(item: Item) {
    const { object, children } = item;
    set(object, "First", children[0]?.object ?? null);
    set(object, "Last", children[children.length - 1]?.object ?? null);
    children.forEach((child, i) => {
      set(child.object, "Parent", object);
      set(child.object, "Prev", children[i - 1]?.object ?? null);
      set(child.object, "Next", children[i + 1]?.object ?? null);
      link(child);
      set(child.object, "Count", child.children.length ? (child.open ? 1 : -1) * visible(child) : null);
    });
  })(top);
  set(top.object, "Count", visible(top) || null);
}

function titleString(doc: MuPDF.PDFDocument, title: string): MuPDF.PDFObject {
  const clean = title.replace(/\p{Cc}+/gu, " ").trim();
  if (!clean) throw new Error("A bookmark must have a title.");
  // A PDF text string: plain bytes for ASCII, otherwise UTF-16BE with its mark.
  return doc.newString(clean);
}

export function addBookmark(doc: MuPDF.PDFDocument, parent: BookmarkPath, index: number, item: { title: string; target: LinkTarget }): void {
  checkIndex(index);
  const { top, count } = readTree(doc);
  const under = itemAt(top, parent);
  if (parent.length >= MAX_DEPTH) throw new Error("Bookmarks cannot have that many levels.");
  if (count >= MAX_OUTLINE_ITEMS) throw new Error("You cannot add more bookmarks to this document.");
  const title = titleString(doc, item.title);
  const entry = targetEntry(doc, item.target);

  if (!top.object.isDictionary()) {
    const outlines = doc.newDictionary();
    outlines.put("Type", doc.newName("Outlines"));
    top.object = doc.addObject(outlines);
    doc.getTrailer().get("Root").put("Outlines", top.object);
  }
  const object = doc.newDictionary();
  object.put("Title", title);
  setTarget(object, entry);
  insert(under, index, { object: doc.addObject(object), open: false, children: [] });
  writeTree(doc, top);
}

/** `open` means nothing for a bookmark with none under it, and is not kept. */
export function updateBookmark(doc: MuPDF.PDFDocument, path: BookmarkPath, patch: BookmarkPatch): void {
  const { top } = readTree(doc);
  const { item } = locate(top, path);
  const title = patch.title === undefined ? undefined : titleString(doc, patch.title);
  const entry = patch.target && targetEntry(doc, patch.target);
  if (title) item.object.put("Title", title);
  if (entry) setTarget(item.object, entry);
  if (patch.open !== undefined) item.open = patch.open;
  writeTree(doc, top);
}

/**
 * Move a bookmark, with those under it. `toParent` is a path in the outline as
 * it is before the move; `index` is the place the bookmark has among that
 * item's children afterwards.
 */
export function moveBookmark(doc: MuPDF.PDFDocument, path: BookmarkPath, toParent: BookmarkPath, index: number): void {
  checkIndex(index);
  const { top } = readTree(doc);
  const { item, parent } = locate(top, path);
  if (path.every((v, i) => toParent[i] === v)) throw new Error("You cannot move a bookmark into itself.");
  const under = itemAt(top, toParent);
  if (toParent.length + height(item) > MAX_DEPTH) throw new Error("Bookmarks cannot have that many levels.");
  const hadChildren = under.children.length > 0;
  const wasOpen = under.open;
  parent.children.splice(parent.children.indexOf(item), 1);
  insert(under, index, item);
  // Reordering an only child must not open its parent.
  if (hadChildren) under.open = wasOpen;
  writeTree(doc, top);
}

export function deleteBookmark(doc: MuPDF.PDFDocument, path: BookmarkPath): void {
  const { top } = readTree(doc);
  const { item, parent } = locate(top, path);
  parent.children.splice(parent.children.indexOf(item), 1);
  writeTree(doc, top);
}
