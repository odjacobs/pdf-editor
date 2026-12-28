/// Finding and removing what a document carries that a reader does not see:
/// metadata, attached files, bookmarks, comments, form fields, hidden text,
/// layers that are switched off, scripts, links, page thumbnails, and what
/// earlier programs and earlier saves left behind.
///
/// inspect() changes nothing. remove() changes the open document directly;
/// making that one undo step is the caller's business. What remove() takes out
/// is only unlinked: the bytes are still in the file until it is saved as a
/// full rewrite with garbage collection (see REMOVAL_LEAVES_TRACES).
///
/// What is and is not found is said at each kind below. In short, hidden text
/// and layer content are looked for in the pages' own content and the form
/// XObjects it draws (and, for layers, in annotation appearances); not in
/// tiling patterns, Type 3 glyphs or soft masks.
import type * as MuPDF from "mupdf";
import type { HiddenItem, HiddenKind } from "./protect-types";

/**
 * MuPDF itself, handed in by whoever loads it. It is only needed for the
 * widths of the standard fonts (to take hidden text out of a line that also
 * has visible text); everything else works without it.
 */
let mupdf: typeof MuPDF | null = null;
export function useMupdf(module: typeof MuPDF): void {
  mupdf = module;
}

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;
type Progress = (done: number, total: number) => void;

const KINDS: HiddenKind[] = [
  "metadata", "attachments", "bookmarks", "comments", "formFields", "hiddenText", "hiddenLayers", "scripts", "links", "thumbnails", "leftovers",
];

/** Every kind, for a one-step "Sanitize". */
export function everything(): HiddenKind[] {
  return [...KINDS];
}

/**
 * After remove(), of any kind, what was removed is no longer part of the
 * document but its bytes are still in the file, and so are earlier versions
 * of the file and objects nothing uses. They go only when the file is saved
 * as a full rewrite with garbage collection: tell the engine's edit that it
 * leaves traces.
 */
export const REMOVAL_LEAVES_TRACES = true;

/** What remove() did, with what it had to leave. */
export interface Removal {
  /** How many of each kind asked for were removed. */
  removed: Partial<Record<HiddenKind, number>>;
  /** In words: what was left in place and why. Empty when nothing was. */
  notes: string[];
  /** Always true: see REMOVAL_LEAVES_TRACES. */
  needsFullRewrite: boolean;
}

const MAX_EXAMPLES = 5;
const MAX_EXAMPLE = 80;
const MAX_PAGES = 50;
/** Far deeper than any real tree; stops a damaged file that nests without end. */
const MAX_DEPTH = 64;
const MAX_ITEMS = 100_000;

// ---- Small helpers ---------------------------------------------------------

/** One line, at most 80 characters. */
function cut(text: string, most = MAX_EXAMPLE): string {
  const line = text.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  return line.length <= most ? line : line.slice(0, most - 1).trimEnd() + "\u{2026}";
}

const plural = (n: number, one: string, many = one + "s") => n + " " + (n === 1 ? one : many);
const quoted = (text: string, most = 40) => "\u{201c}" + cut(text, most) + "\u{201d}";
const textOf = (o: Obj): string => (o.isString() ? o.asString() : "");
const nameOf = (o: Obj): string => (o.isName() ? o.asName() : "");
const numberOf = (o: Obj, otherwise = 0): number => (o.isNumber() ? o.asNumber() : otherwise);
const idOf = (o: Obj): number => (o.isIndirect() ? o.asIndirect() : 0);
const isDict = (o: Obj): boolean => o.isDictionary() || o.isStream();

function items(array: Obj): Obj[] {
  return array.isArray() ? Array.from({ length: array.length }, (_, i) => array.get(i)) : [];
}

function keysOf(dict: Obj): string[] {
  const keys: string[] = [];
  if (isDict(dict)) dict.forEach((_, key) => keys.push(String(key)));
  return keys;
}

function size(bytes: number): string {
  if (bytes < 1024) return plural(bytes, "byte");
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
  return Math.round(bytes / 104857.6) / 10 + " MB";
}

function pageList(pages: Iterable<number>): number[] {
  return [...new Set(pages)].sort((a, b) => a - b).slice(0, MAX_PAGES);
}

function item(kind: HiddenKind, count: number, examples: string[], pages?: Iterable<number>): HiddenItem {
  const made: HiddenItem = { kind, count, examples: examples.slice(0, MAX_EXAMPLES).map((e) => cut(e)) };
  if (pages) made.pages = pageList(pages);
  return made;
}

function latin1(bytes: Uint8Array, from = 0, to = bytes.length): string {
  let text = "";
  for (let i = from; i < to; i += 8192) text += String.fromCharCode(...bytes.subarray(i, Math.min(to, i + 8192)));
  return text;
}

function streamBytes(stream: Obj): Uint8Array {
  const buffer = stream.readStream();
  try {
    return buffer.asUint8Array().slice();
  } finally {
    buffer.destroy();
  }
}

interface Ctx {
  doc: Doc;
  root: Obj;
  pages: Obj[];
  /** Page index by the page's object number. */
  pageOf: Map<number, number>;
}

function context(doc: Doc): Ctx {
  const count = doc.countPages();
  const pages: Obj[] = [];
  const pageOf = new Map<number, number>();
  for (let i = 0; i < count; i++) {
    const page = doc.findPage(i);
    pages.push(page);
    pageOf.set(idOf(page), i);
  }
  return { doc, root: doc.getTrailer().get("Root"), pages, pageOf };
}

/** The dictionaries a page lists as annotations. */
function annotsOn(page: Obj): Obj[] {
  const list = page.get("Annots");
  const found: Obj[] = [];
  if (list.isArray()) {
    for (let i = 0; i < list.length; i++) {
      const annot = list.get(i);
      if (annot.isDictionary()) found.push(annot);
    }
  }
  return found;
}

const subtypeOf = (annot: Obj) => nameOf(annot.get("Subtype"));

/**
 * Take annotations off a page: those picked, the pop-up windows that belong
 * to them, and replies to them. Each is also deleted as an object, so that
 * nothing else in the file (a structure tree, say) keeps it alive. Returns
 * how many were picked.
 */
function dropAnnots(ctx: Ctx, page: Obj, pick: (annot: Obj, subtype: string) => boolean): number {
  const list = page.get("Annots");
  if (!list.isArray()) return 0;
  const entries = items(list).map((annot, index) => ({ annot, index, id: annot.isDictionary() ? idOf(annot) : 0, gone: false }));
  let picked = 0;
  const gone = new Set<number>();
  const popups = new Set<number>();
  const take = (entry: (typeof entries)[number]) => {
    entry.gone = true;
    if (entry.id) gone.add(entry.id);
    const popup = idOf(entry.annot.get("Popup"));
    if (popup) popups.add(popup);
  };
  for (const entry of entries) {
    if (!entry.annot.isDictionary() || !pick(entry.annot, subtypeOf(entry.annot))) continue;
    take(entry);
    picked++;
  }
  if (!picked) return 0;
  for (let again = true; again; ) {
    again = false;
    for (const entry of entries) {
      if (entry.gone || !entry.annot.isDictionary()) continue;
      const reply = idOf(entry.annot.get("IRT"));
      const parent = subtypeOf(entry.annot) === "Popup" ? idOf(entry.annot.get("Parent")) : 0;
      if ((reply && gone.has(reply)) || (parent && gone.has(parent)) || (entry.id && popups.has(entry.id))) {
        take(entry);
        again = true;
      }
    }
  }
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i].gone) list.delete(entries[i].index);
  if (!list.length) page.delete("Annots");
  for (const id of gone) ctx.doc.deleteObject(id);
  return picked;
}

/** Every entry of a name tree, with its key. */
function nameTree(top: Obj, visit: (key: string, value: Obj) => void): void {
  const seen = new Set<number>();
  let count = 0;
  (function walk(node: Obj, depth: number) {
    if (depth > MAX_DEPTH || !node.isDictionary()) return;
    const id = idOf(node);
    if (id) {
      if (seen.has(id)) return;
      seen.add(id);
    }
    const names = node.get("Names");
    if (names.isArray()) for (let i = 0; i + 1 < names.length && count < MAX_ITEMS; i += 2, count++) visit(textOf(names.get(i)), names.get(i + 1));
    const kids = node.get("Kids");
    if (kids.isArray()) for (let i = 0; i < kids.length; i++) walk(kids.get(i), depth + 1);
  })(top, 0);
}

/** Remove one of the catalog's name trees, and /Names itself when nothing is left in it. */
function dropNames(ctx: Ctx, key: string): void {
  const names = ctx.root.get("Names");
  if (!names.isDictionary() || names.get(key).isNull()) return;
  names.delete(key);
  if (!keysOf(names).length) ctx.root.delete("Names");
}

/** What can only be found by looking at every object of the file. */
interface Sweep {
  /** Objects with /Metadata, other than the catalog. */
  metadata: Obj[];
  /** Objects with /PieceInfo or /LastModified. */
  priv: Obj[];
  /** Objects with /AF (associated files), other than the catalog. */
  files: Obj[];
  /** Action dictionaries of the kinds removed as scripts. */
  actions: Obj[];
}

function sweep(ctx: Ctx): Sweep {
  const found: Sweep = { metadata: [], priv: [], files: [], actions: [] };
  const rootId = idOf(ctx.root);
  const count = ctx.doc.countObjects();
  for (let id = 1; id < count; id++) {
    try {
      const object = ctx.doc.newIndirect(id);
      if (!isDict(object)) continue;
      if (id !== rootId && !object.get("Metadata").isNull()) found.metadata.push(object);
      if (!object.get("PieceInfo").isNull() || (!object.get("LastModified").isNull() && nameOf(object.get("Type")) !== "OCG")) found.priv.push(object);
      if (id !== rootId && !object.get("AF").isNull()) found.files.push(object);
      if (isUnwanted(object)) found.actions.push(object);
    } catch {
      // An object that cannot be read holds nothing that can be listed.
    }
  }
  return found;
}

// ---- Metadata --------------------------------------------------------------
//
// Found: every entry of the trailer's /Info, the catalog's /Metadata stream,
// and /Metadata on any other object of the file (pages, pictures, fonts).
// MuPDF writes an /Info with its own name into the catalog of the documents
// it makes; that is found and removed too.

const INFO_ORDER = ["Title", "Author", "Subject", "Keywords", "Creator", "Producer", "CreationDate", "ModDate"];

function findMetadata(ctx: Ctx, swept: Sweep) {
  const info = ctx.doc.getTrailer().get("Info");
  const stray = ctx.root.get("Info");
  const entries: string[] = [];
  let count = 0;
  for (const dict of [info, stray]) {
    if (!dict.isDictionary()) continue;
    const keys = keysOf(dict).sort((a, b) => (INFO_ORDER.indexOf(a) + 1 || 99) - (INFO_ORDER.indexOf(b) + 1 || 99));
    for (const key of keys) {
      const value = dict.get(key);
      count++;
      entries.push(key + ": " + (value.isString() ? value.asString() : value.isName() ? value.asName() : value.toString()));
    }
  }
  const packet = ctx.root.get("Metadata");
  const packets: string[] = [];
  if (!packet.isNull()) {
    count++;
    const length = packet.isStream() ? numberOf(packet.get("Length"), -1) : -1;
    packets.push("XMP metadata of the document" + (length >= 0 ? " (" + size(length) + ")" : ""));
  }
  if (swept.metadata.length) {
    count += swept.metadata.length;
    packets.push("XMP metadata on " + plural(swept.metadata.length, "other object") + " (pages, images)");
  }
  const examples = [...entries.slice(0, MAX_EXAMPLES - packets.length), ...packets];
  return { count, examples, info, stray, hasPacket: !packet.isNull() };
}

function removeMetadata(ctx: Ctx, swept: Sweep): number {
  const found = findMetadata(ctx, swept);
  if (found.info.isDictionary()) for (const key of keysOf(found.info)) found.info.delete(key);
  if (!found.stray.isNull()) ctx.root.delete("Info");
  if (found.hasPacket) ctx.root.delete("Metadata");
  for (const object of swept.metadata) object.delete("Metadata");
  return found.count;
}

// ---- Attachments -----------------------------------------------------------
//
// Found: every entry of the EmbeddedFiles name tree (also one that only
// names a file outside the document), file-attachment annotations, and files
// tied to an object through /AF that are in neither.

function fileLine(spec: Obj, fallback: string): string {
  let name = fallback;
  let bytes = -1;
  if (spec.isDictionary()) {
    name = textOf(spec.get("UF")) || textOf(spec.get("F")) || fallback;
    const files = spec.get("EF");
    if (files.isDictionary()) {
      for (const key of ["UF", "F", "Unix", "Mac", "DOS"]) {
        const stream = files.get(key);
        if (!stream.isStream()) continue;
        bytes = numberOf(stream.get("Params", "Size"), numberOf(stream.get("Length"), -1));
        break;
      }
    }
  } else if (spec.isString()) name = spec.asString();
  return (name || "attachment") + (bytes >= 0 ? " (" + size(bytes) + ")" : "");
}

function findAttachments(ctx: Ctx, swept: Sweep) {
  const examples: string[] = [];
  const pages: number[] = [];
  const listed = new Set<number>();
  let count = 0;
  nameTree(ctx.root.get("Names", "EmbeddedFiles"), (key, spec) => {
    count++;
    if (idOf(spec)) listed.add(idOf(spec));
    if (examples.length < MAX_EXAMPLES) examples.push(fileLine(spec, key));
  });
  ctx.pages.forEach((page, index) => {
    for (const annot of annotsOn(page)) {
      if (subtypeOf(annot) !== "FileAttachment") continue;
      count++;
      pages.push(index);
      if (idOf(annot.get("FS"))) listed.add(idOf(annot.get("FS")));
      if (examples.length < MAX_EXAMPLES) examples.push(fileLine(annot.get("FS"), "attachment") + ", attached to page " + (index + 1));
    }
  });
  const holders = swept.files.slice();
  if (!ctx.root.get("AF").isNull()) holders.push(ctx.root);
  for (const holder of holders) {
    const tied = holder.get("AF");
    for (const spec of tied.isArray() ? items(tied) : [tied]) {
      if (!spec.isDictionary() || (idOf(spec) && listed.has(idOf(spec)))) continue;
      if (idOf(spec)) listed.add(idOf(spec));
      count++;
      if (examples.length < MAX_EXAMPLES) examples.push(fileLine(spec, "attachment") + ", connected to a part of the document");
    }
  }
  return { count, examples, pages, holders };
}

function removeAttachments(ctx: Ctx, swept: Sweep): number {
  const found = findAttachments(ctx, swept);
  dropNames(ctx, "EmbeddedFiles");
  for (const holder of found.holders) holder.delete("AF");
  for (const page of ctx.pages) dropAnnots(ctx, page, (_, subtype) => subtype === "FileAttachment");
  return found.count;
}

// ---- Bookmarks -------------------------------------------------------------

function outlineItems(ctx: Ctx): Obj[] {
  const found: Obj[] = [];
  const seen = new Set<number>();
  (function siblings(first: Obj, depth: number) {
    for (let at = first; at.isDictionary() && depth < MAX_DEPTH && found.length < MAX_ITEMS; at = at.get("Next")) {
      const id = idOf(at);
      if (id) {
        if (seen.has(id)) return;
        seen.add(id);
      }
      found.push(at);
      siblings(at.get("First"), depth + 1);
    }
  })(ctx.root.get("Outlines", "First"), 0);
  return found;
}

function findBookmarks(ctx: Ctx) {
  const all = outlineItems(ctx);
  return { count: all.length, examples: all.slice(0, MAX_EXAMPLES).map((o) => textOf(o.get("Title")) || "(no title)") };
}

function removeBookmarks(ctx: Ctx): number {
  const count = outlineItems(ctx).length;
  if (!ctx.root.get("Outlines").isNull()) ctx.root.delete("Outlines");
  if (nameOf(ctx.root.get("PageMode")) === "UseOutlines") ctx.root.delete("PageMode");
  return count;
}

// ---- Comments --------------------------------------------------------------
//
// Found: every annotation a page lists that is not a link, a form field's
// widget or a pop-up window (those go with their comment). That includes
// file attachments pinned to a page, which are also counted as attachments.

const NOT_COMMENTS = new Set(["Link", "Widget", "Popup"]);
const isComment = (_: Obj, subtype: string) => !NOT_COMMENTS.has(subtype);

function findComments(ctx: Ctx) {
  const examples: string[] = [];
  const pages: number[] = [];
  let count = 0;
  ctx.pages.forEach((page, index) => {
    for (const annot of annotsOn(page)) {
      const subtype = subtypeOf(annot);
      if (!isComment(annot, subtype)) continue;
      count++;
      pages.push(index);
      if (examples.length >= MAX_EXAMPLES) continue;
      const author = textOf(annot.get("T"));
      const words = textOf(annot.get("Contents"));
      examples.push((subtype || "Comment") + (author ? " by " + cut(author, 24) : "") + (words ? ": " + words : ", page " + (index + 1)));
    }
  });
  return { count, examples, pages };
}

function removeComments(ctx: Ctx): number {
  let count = 0;
  for (const page of ctx.pages) count += dropAnnots(ctx, page, isComment);
  return count;
}

// ---- Form fields -----------------------------------------------------------
//
// Found: the fields of /AcroForm (those that have a value of their own, not
// the groups above them); when there are none, the widgets on the pages.
// Removed by MuPDF's bake of widgets: what each field shows becomes page
// content, and the fields, their values and /AcroForm go. Which widgets
// MuPDF bakes (hidden ones, ones not for viewing) is MuPDF's decision.

const FIELD_KINDS: Record<string, string> = { Tx: "text", Ch: "list", Sig: "signature" };

function inherited(field: Obj, key: string): Obj {
  let at = field;
  for (let depth = 0; depth < MAX_DEPTH && at.isDictionary(); depth++) {
    const value = at.get(key);
    if (!value.isNull()) return value;
    at = at.get("Parent");
  }
  return field.get(key);
}

function fieldName(field: Obj): string {
  const parts: string[] = [];
  let at = field;
  for (let depth = 0; depth < MAX_DEPTH && at.isDictionary(); depth++) {
    const part = at.get("T");
    if (part.isString()) parts.unshift(part.asString());
    at = at.get("Parent");
  }
  return parts.join(".");
}

function fieldKind(field: Obj): string {
  const type = nameOf(inherited(field, "FT"));
  if (type !== "Btn") return FIELD_KINDS[type] ?? "field";
  const flags = numberOf(inherited(field, "Ff"));
  return flags & 65536 ? "button" : flags & 32768 ? "radio button" : "check box";
}

/** Every node of the field tree: the fields, and the groups above them. */
function fieldNodes(ctx: Ctx): { node: Obj; terminal: boolean }[] {
  const found: { node: Obj; terminal: boolean }[] = [];
  const seen = new Set<number>();
  (function walk(list: Obj, depth: number) {
    if (!list.isArray() || depth > MAX_DEPTH) return;
    for (let i = 0; i < list.length && found.length < MAX_ITEMS; i++) {
      const node = list.get(i);
      if (!node.isDictionary()) continue;
      const id = idOf(node);
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      const kids = node.get("Kids");
      // A kid with a name is a field under this one; one without is a widget of this field.
      const group = kids.isArray() && items(kids).some((kid) => kid.isDictionary() && kid.get("T").isString());
      found.push({ node, terminal: !group });
      if (group) walk(kids, depth + 1);
    }
  })(ctx.root.get("AcroForm", "Fields"), 0);
  return found;
}

function findFormFields(ctx: Ctx) {
  const fields = fieldNodes(ctx).filter((f) => f.terminal);
  const pages: number[] = [];
  let widgets = 0;
  ctx.pages.forEach((page, index) => {
    for (const annot of annotsOn(page)) {
      if (subtypeOf(annot) !== "Widget") continue;
      widgets++;
      pages.push(index);
    }
  });
  const examples = fields.slice(0, MAX_EXAMPLES).map((f) => (fieldName(f.node) || "(no name)") + " (" + fieldKind(f.node) + ")");
  if (!fields.length && widgets) examples.push(plural(widgets, "field") + " on the pages, but not in the form of the document");
  return { count: fields.length || widgets, examples, pages, widgets };
}

function removeFormFields(ctx: Ctx): number {
  const found = findFormFields(ctx);
  const form = ctx.root.get("AcroForm");
  const asks = form.isDictionary() ? form.get("NeedAppearances") : form;
  if (found.widgets && asks.isBoolean() && asks.asBoolean()) {
    // The file tells readers to draw its fields themselves, and MuPDF then shows them as it draws them, not as
    // the file has them drawn. Baking takes what the file has: so MuPDF's own drawing is first put in the file.
    for (const index of new Set(found.pages)) {
      const page = ctx.doc.loadPage(index);
      try {
        for (const widget of page.getWidgets()) {
          widget.setFlags(widget.getFlags());
          widget.update();
        }
      } finally {
        page.destroy();
      }
    }
  }
  // Baking loads and rewrites every page, so it is only done when there is something to bake.
  if (found.widgets) {
    ctx.doc.bake(false, true);
    for (const page of ctx.pages) {
      const list = page.get("Annots");
      if (list.isArray() && !list.length) page.delete("Annots");
    }
  }
  if (!ctx.root.get("AcroForm").isNull()) ctx.root.delete("AcroForm");
  return found.count;
}

// ---- Scripts ---------------------------------------------------------------
//
// Found: document-level scripts (the JavaScript name tree); the action run
// when the document opens; the actions tied to events (/AA) of the document,
// pages, annotations and form fields; the action (/A) of links, other
// annotations, form fields and bookmarks; in each of these, every action of
// a chain. Of those actions, the ones counted and removed are JavaScript,
// Launch, SubmitForm, ImportData, GoToR and GoToE (and a web link whose
// address is itself a script). Last, any such action that is an object of
// its own somewhere else in the file. Not looked at: scripts inside XFA form
// data, and actions written directly inside objects other than those above.

const UNWANTED = new Set(["JavaScript", "Launch", "SubmitForm", "ImportData", "GoToR", "GoToE"]);

function isUnwanted(action: Obj): boolean {
  if (!action.isDictionary() || action.isStream()) return false;
  const kind = nameOf(action.get("S"));
  if (!kind) return false;
  if (UNWANTED.has(kind) || !action.get("JS").isNull()) return true;
  return kind === "URI" && /^\s*javascript:/i.test(textOf(action.get("URI")));
}

/** An action and those that follow it. */
function chain(action: Obj): Obj[] {
  const all: Obj[] = [];
  const seen = new Set<number>();
  (function add(at: Obj, depth: number) {
    if (!at.isDictionary() || depth > MAX_DEPTH || all.length >= 1000) return;
    const id = idOf(at);
    if (id) {
      if (seen.has(id)) return;
      seen.add(id);
    }
    all.push(at);
    const next = at.get("Next");
    if (next.isArray()) for (const one of items(next)) add(one, depth + 1);
    else add(next, depth + 1);
  })(action, 0);
  return all;
}

const EVENTS: Record<string, string> = {
  O: "when opened", C: "when closed", WC: "before close", WS: "before save", DS: "after save", WP: "before print", DP: "after print",
  E: "when the pointer is on it", X: "when the pointer leaves", D: "on mouse press", U: "on a click", Fo: "when it gets the focus", Bl: "when it loses the focus",
  PO: "when its page opens", PC: "when its page closes", PV: "when its page shows", PI: "when its page hides",
  K: "when you type in it", F: "to format its value", V: "to examine its value",
};

function fileName(spec: Obj): string {
  if (spec.isString()) return spec.asString();
  return spec.isDictionary() ? textOf(spec.get("UF")) || textOf(spec.get("F")) : "";
}

function describeAction(action: Obj): string {
  const kind = nameOf(action.get("S"));
  const file = fileName(action.get("F"));
  switch (kind) {
    case "Launch":
      return "starts a program or opens a file" + (file ? ": " + file : "");
    case "SubmitForm":
      return "sends the form data to " + (file || "an address");
    case "ImportData":
      return "reads form data from a file" + (file ? ": " + file : "");
    case "GoToR":
      return "opens a different file" + (file ? ": " + file : "");
    case "GoToE":
      return "opens an attached file";
    case "URI":
      return "script in a web address";
  }
  const script = action.get("JS");
  let source = "";
  try {
    source = script.isStream() ? latin1(streamBytes(script).subarray(0, 200)) : textOf(script);
  } catch {
    // A script that cannot be read is still a script.
  }
  return "script" + (source.trim() ? ": " + source : "");
}

/** A place an action can be: holder[key]. */
interface Site {
  holder: Obj;
  key: string;
  where: string;
  /** The dictionary holder is the /AA of, to tidy up afterwards. */
  owner: Obj | null;
  /** One of a form field's own scripts: as typed, format, validation, calculation. */
  fieldScript: boolean;
  page: number;
  /** The link annotation this is the action of. */
  link: Obj | null;
}

function findScripts(ctx: Ctx, swept: Sweep) {
  const sites: Site[] = [];
  const add = (holder: Obj, key: string, where: string, page = -1, link: Obj | null = null) => {
    if (holder.get(key).isDictionary()) sites.push({ holder, key, where, owner: null, fieldScript: false, page, link });
  };
  const events = (owner: Obj, where: string, field: boolean, page = -1) => {
    const more = owner.get("AA");
    if (!more.isDictionary()) return;
    for (const key of keysOf(more)) {
      if (!more.get(key).isDictionary()) continue;
      const fieldScript = field && ["K", "F", "V", "C"].includes(key);
      const when = fieldScript && key === "C" ? "to calculate its value" : (EVENTS[key] ?? "on an event");
      sites.push({ holder: more, key, where: where + ", " + when, owner, fieldScript, page, link: null });
    }
  };
  add(ctx.root, "OpenAction", "When the document opens");
  events(ctx.root, "The document", false);
  const named: { key: string; action: Obj }[] = [];
  nameTree(ctx.root.get("Names", "JavaScript"), (key, action) => named.push({ key, action }));
  const visited = new Set<number>();
  ctx.pages.forEach((page, index) => {
    const here = "Page " + (index + 1);
    events(page, here, false, index);
    for (const annot of annotsOn(page)) {
      const subtype = subtypeOf(annot);
      if (idOf(annot)) visited.add(idOf(annot));
      const where = here + ", " + (subtype === "Link" ? "link" : subtype === "Widget" ? "field " + quoted(fieldName(annot), 24) : (subtype || "comment").toLowerCase());
      add(annot, "A", where, index, subtype === "Link" ? annot : null);
      events(annot, where, subtype === "Widget", index);
    }
  });
  for (const mark of outlineItems(ctx)) add(mark, "A", "Bookmark " + quoted(textOf(mark.get("Title")), 24));
  for (const { node } of fieldNodes(ctx)) {
    if (idOf(node) && visited.has(idOf(node))) continue;
    const where = "Field " + quoted(fieldName(node), 24);
    add(node, "A", where);
    events(node, where, true);
  }

  const lines: string[] = [];
  const pages: number[] = [];
  const reached = new Set<number>();
  let count = 0;
  let fieldScripts = 0;
  for (const { key, action } of named) {
    count++;
    if (idOf(action)) reached.add(idOf(action));
    lines.push("Document script " + quoted(key, 24) + (action.isDictionary() ? ": " + describeAction(action).replace(/^script:? ?/, "") : ""));
  }
  for (const site of sites) {
    for (const action of chain(site.holder.get(site.key))) {
      if (idOf(action)) reached.add(idOf(action));
      if (!isUnwanted(action)) continue;
      count++;
      if (site.fieldScript) fieldScripts++;
      if (site.page >= 0) pages.push(site.page);
      if (lines.length < MAX_EXAMPLES) lines.push(site.where + ": " + describeAction(action));
    }
  }
  const stray = swept.actions.filter((action) => !reached.has(idOf(action)));
  count += stray.length;
  const examples: string[] = [];
  if (fieldScripts) examples.push("Form fields lose " + plural(fieldScripts, "script") + " that format, examine or calculate values");
  const tail = stray.length ? [plural(stray.length, "more script or action", "more scripts or actions") + " in other parts of the file"] : [];
  examples.push(...lines.slice(0, MAX_EXAMPLES - examples.length - tail.length), ...tail);
  return { count, examples, pages, sites, named, stray };
}

function removeScripts(ctx: Ctx, swept: Sweep): number {
  const found = findScripts(ctx, swept);
  const doomed = new Set<number>();
  const deadLinks = new Map<number, Set<number>>();
  for (const site of found.sites) {
    const all = chain(site.holder.get(site.key));
    const kept = all.filter((action) => !isUnwanted(action));
    if (kept.length === all.length) continue;
    for (const action of all) if (isUnwanted(action) && idOf(action)) doomed.add(idOf(action));
    if (!kept.length) site.holder.delete(site.key);
    else {
      // What is left of the chain, one after the other.
      kept.forEach((action, i) => {
        if (i + 1 < kept.length) action.put("Next", kept[i + 1]);
        else if (!action.get("Next").isNull()) action.delete("Next");
      });
      site.holder.put(site.key, kept[0]);
    }
    if (site.owner && !keysOf(site.holder).length) site.owner.delete("AA");
    // A link that led only there leads nowhere now.
    if (site.link && idOf(site.link) && site.link.get("A").isNull() && site.link.get("Dest").isNull()) {
      if (!deadLinks.has(site.page)) deadLinks.set(site.page, new Set());
      deadLinks.get(site.page)!.add(idOf(site.link));
    }
  }
  for (const [page, ids] of deadLinks) dropAnnots(ctx, ctx.pages[page], (annot) => ids.has(idOf(annot)));
  for (const { action } of found.named) if (idOf(action)) doomed.add(idOf(action));
  dropNames(ctx, "JavaScript");
  for (const action of found.stray) doomed.add(idOf(action));
  for (const id of doomed) ctx.doc.deleteObject(id);
  // With the calculation scripts gone, their order means nothing.
  const form = ctx.root.get("AcroForm");
  if (form.isDictionary() && !form.get("CO").isNull()) form.delete("CO");
  return found.count;
}

// ---- Links -----------------------------------------------------------------

function linkGroup(annot: Obj): string {
  const action = annot.get("A");
  const kind = action.isDictionary() ? nameOf(action.get("S")) : "";
  if (kind === "URI") {
    const address = textOf(action.get("URI"));
    const web = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/:?#]+)/i.exec(address);
    if (web) return web[1].toLowerCase();
    return /^mailto:/i.test(address) ? "Mail addresses" : "Other addresses";
  }
  if (kind === "GoTo" || (!kind && !annot.get("Dest").isNull())) return "Locations in this document";
  if (kind === "GoToR" || kind === "GoToE" || kind === "Launch") return "Other files";
  return kind ? "Other actions" : "No destination";
}

function findLinks(ctx: Ctx) {
  const groups = new Map<string, number>();
  const pages: number[] = [];
  let count = 0;
  ctx.pages.forEach((page, index) => {
    for (const annot of annotsOn(page)) {
      if (subtypeOf(annot) !== "Link") continue;
      count++;
      pages.push(index);
      const group = linkGroup(annot);
      groups.set(group, (groups.get(group) ?? 0) + 1);
    }
  });
  const examples = [...groups].sort((a, b) => b[1] - a[1]).map(([group, n]) => cut(group, 60) + ": " + plural(n, "link"));
  return { count, examples, pages };
}

function removeLinks(ctx: Ctx): number {
  let count = 0;
  for (const page of ctx.pages) count += dropAnnots(ctx, page, (_, subtype) => subtype === "Link");
  return count;
}

// ---- Thumbnails ------------------------------------------------------------

function findThumbnails(ctx: Ctx) {
  const pages: number[] = [];
  ctx.pages.forEach((page, index) => {
    if (!page.get("Thumb").isNull()) pages.push(index);
  });
  return { count: pages.length, examples: pages.length ? [pages.length === 1 ? "A thumbnail of page " + (pages[0] + 1) : "Thumbnails of " + pages.length + " pages"] : [], pages };
}

function removeThumbnails(ctx: Ctx): number {
  const found = findThumbnails(ctx);
  for (const index of found.pages) ctx.pages[index].delete("Thumb");
  return found.count;
}

// ---- Leftovers -------------------------------------------------------------
//
// Found: how many earlier versions of the file are kept inside it (MuPDF's
// count of the file's cross-reference sections, less one; a file prepared
// for fast web view may count one too many); /PieceInfo and /LastModified
// on any object; the catalog's /SpiderInfo (web capture) and /Collection
// (portfolio); /Metadata on pages (also counted as metadata). Objects that
// nothing uses are not counted. The document's /ID is kept.
//
// remove() takes out the private data. Earlier versions and unused objects
// go when the file is saved as a full rewrite, and not before.

function findLeftovers(ctx: Ctx, swept: Sweep) {
  let earlier: number | null = null;
  try {
    earlier = Math.max(0, ctx.doc.countVersions() - 1);
  } catch {
    // Then it cannot be told.
  }
  const programs = new Set<string>();
  for (const object of swept.priv) for (const key of keysOf(object.get("PieceInfo"))) programs.add(key);
  const web = !ctx.root.get("SpiderInfo").isNull();
  const portfolio = !ctx.root.get("Collection").isNull();
  const described = ctx.pages.filter((page) => !page.get("Metadata").isNull());
  const data = swept.priv.length + (web ? 1 : 0) + (portfolio ? 1 : 0) + described.length;
  const lines: string[] = [];
  if (earlier === null) lines.push("The file can contain earlier versions. The program cannot examine this here.");
  else if (earlier) lines.push(plural(earlier, "earlier version") + " of the file inside it");
  if (swept.priv.length) {
    const names = [...programs].slice(0, 3).join(", ");
    lines.push("Private data of programs on " + plural(swept.priv.length, "object") + (names ? " (" + names + ")" : ""));
  }
  if (web) lines.push("Data from a web capture");
  if (portfolio) lines.push("Portfolio layout of the attachments");
  if (described.length) lines.push("Metadata on " + plural(described.length, "page"));
  const examples = [...lines.slice(0, MAX_EXAMPLES - 1), "The program cannot count unused objects here. A full save removes them."];
  return { count: (earlier ?? 0) + data, data, offered: data > 0 || earlier !== 0, examples, described, web, portfolio };
}

function removeLeftovers(ctx: Ctx, swept: Sweep): number {
  const found = findLeftovers(ctx, swept);
  for (const object of swept.priv) {
    if (!object.get("PieceInfo").isNull()) object.delete("PieceInfo");
    if (!object.get("LastModified").isNull()) object.delete("LastModified");
  }
  if (found.web) {
    ctx.root.delete("SpiderInfo");
    dropNames(ctx, "URLS");
    dropNames(ctx, "IDS");
  }
  if (found.portfolio) ctx.root.delete("Collection");
  for (const page of found.described) page.delete("Metadata");
  return found.data;
}

// ---- Page content: hidden text and hidden layers ---------------------------
//
// The content of every page is read once, operator by operator, following
// the graphics state as far as is needed here: q/Q, the matrix, a box around
// the clipping area, the text state, and marked content. Form XObjects drawn
// with Do are read too, in the state they are drawn in.
//
// Hidden text is a text-showing operator (Tj, TJ, ' or ") that
//   - is drawn with render mode 3 (invisible); or
//   - is drawn with render mode 7 (added to the clipping area and not
//     painted) when nothing is then painted through that clip. When
//     something is, the text shows as the shape of what is painted, and it
//     is left alone; or
//   - lies wholly outside the page's crop box, or wholly outside a box
//     around the clipping area in effect ("clipped away"). Where the text
//     lies is worked out from the font's widths when the file gives them and
//     generously otherwise (and not at all for vertical and Type 3 fonts),
//     so text is only called hidden here when it certainly is.
// Not found: text hidden in other ways (white on white, covered by a
// picture, of no size, fully transparent, clipped by a shape that is not a
// box), and text in annotation appearances, tiling patterns, Type 3 glyphs
// and soft masks.
//
// Hidden layer content is what is drawn inside marked content whose /OC
// property is hidden in the default configuration, a form or picture
// XObject with such an /OC, and an annotation with one. A group is hidden
// when the default configuration switches it off (/OFF, or /BaseState /OFF
// without /ON); a membership dictionary by its /P policy or its /VE
// expression. /AS (automatic states by use) and the other configurations
// are not looked at. Content inside annotation appearances is found;
// content inside tiling patterns, Type 3 glyphs and soft masks is not, and
// would show once the layers are gone.
//
// Removing takes out the operators that paint (text, paths, pictures,
// shadings, forms) and nothing else: operators that set the graphics state
// stay, so what is drawn afterwards is drawn as before. When a removed
// piece of text is followed on the same line by text that stays, a TJ with
// only a number moves the following text to where it was.

type Box = number[];
type Mat = number[];
const IDENTITY: Mat = [1, 0, 0, 1, 0, 0];

/** First a, then b. */
function mul(a: Mat, b: Mat): Mat {
  return [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ];
}

/** A box around a box seen through a matrix. */
function boxThrough(b: Box, m: Mat): Box {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of [[b[0], b[1]], [b[2], b[1]], [b[0], b[3]], [b[2], b[3]]]) {
    const px = m[0] * x + m[2] * y + m[4];
    const py = m[1] * x + m[3] * y + m[5];
    if (px < x0) x0 = px;
    if (px > x1) x1 = px;
    if (py < y0) y0 = py;
    if (py > y1) y1 = py;
  }
  return [x0, y0, x1, y1];
}

/** What two boxes share; a box of no size when nothing. */
function intersect(a: Box | null, b: Box): Box {
  if (!a) return b;
  const r = [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
  return r[0] < r[2] && r[1] < r[3] ? r : [0, 0, 0, 0];
}

/** Whether nothing of the box can show through the clip. */
const outside = (box: Box, clip: Box) =>
  clip[0] >= clip[2] || clip[1] >= clip[3] || box[2] <= clip[0] || box[0] >= clip[2] || box[3] <= clip[1] || box[1] >= clip[3];

const WHITE = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) WHITE[c] = 1;
/** Bytes that can be part of a name, a number or an operator. */
const REGULAR = new Uint8Array(256).fill(1);
for (const c of [0, 9, 10, 12, 13, 32, 0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]) REGULAR[c] = 0;

function skipString(b: Uint8Array, i: number): number {
  let depth = 1;
  for (i++; i < b.length && depth; i++) {
    if (b[i] === 0x5c) i++;
    else if (b[i] === 0x28) depth++;
    else if (b[i] === 0x29) depth--;
  }
  return i;
}

function skipDictionary(b: Uint8Array, i: number): number {
  let depth = 0;
  while (i < b.length) {
    const c = b[i];
    if (c === 0x3c && b[i + 1] === 0x3c) {
      depth++;
      i += 2;
    } else if (c === 0x3e && b[i + 1] === 0x3e) {
      i += 2;
      if (--depth <= 0) return i;
    } else if (c === 0x28) i = skipString(b, i);
    else if (c === 0x3c) {
      while (i < b.length && b[i] !== 0x3e) i++;
      i++;
    } else i++;
  }
  return b.length;
}

function readNumber(b: Uint8Array, from: number, to: number): number {
  let i = from;
  let sign = 1;
  if (b[i] === 0x2d) {
    sign = -1;
    i++;
  } else if (b[i] === 0x2b) i++;
  let value = 0;
  for (; i < to && b[i] >= 48 && b[i] <= 57; i++) value = value * 10 + (b[i] - 48);
  if (b[i] === 0x2e) {
    let scale = 0.1;
    for (i++; i < to && b[i] >= 48 && b[i] <= 57; i++, scale /= 10) value += (b[i] - 48) * scale;
  }
  return sign * value;
}

/** How many bytes the data of an inline image takes, from its dictionary; null when it is compressed or cannot be told. */
function inlineLength(dict: string): number | null {
  if (/\/(?:F|Filter)(?![A-Za-z])/.test(dict)) return null;
  const number = (key: string) => {
    const m = new RegExp("/(?:" + key + ")\\s+(\\d+)").exec(dict);
    return m ? Number(m[1]) : null;
  };
  const width = number("W|Width");
  const height = number("H|Height");
  if (width === null || height === null) return null;
  let bits: number;
  if (/\/(?:IM|ImageMask)\s+true/.test(dict)) bits = 1;
  else {
    const space = /\/(?:CS|ColorSpace)\s*(\/[A-Za-z]+|\[)/.exec(dict)?.[1];
    const parts = space === "/G" || space === "/DeviceGray" || space === "/I" || space === "/Indexed" || space === "[" ? 1 : space === "/RGB" || space === "/DeviceRGB" ? 3 : space === "/CMYK" || space === "/DeviceCMYK" ? 4 : 0;
    const depth = number("BPC|BitsPerComponent");
    // "[" is an indexed space written out: one number to a pixel. Any other named space is not known here.
    if (!parts || depth === null || (space === "[" && !/\[\s*\/(?:I|Indexed)\b/.test(dict))) return null;
    bits = parts * depth;
  }
  return Math.ceil((width * bits) / 8) * height;
}

/** A number as written in a content stream. */
function written(n: number): string {
  const text = n.toFixed(4);
  return text.includes(".") ? text.replace(/\.?0+$/, "") || "0" : text;
}

const unescapeName = (name: string) => name.replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

/** The strings (as bytes) and numbers of a text-showing operator's operands. */
function readShow(b: Uint8Array, from: number, to: number, op: string): (number[] | number)[] {
  const parts: (number[] | number)[] = [];
  let i = from;
  while (i < to) {
    const c = b[i];
    if (c === 0x28) {
      const bytes: number[] = [];
      let depth = 1;
      i++;
      while (i < to && depth) {
        const ch = b[i++];
        if (ch === 0x5c) {
          const e = b[i++];
          if (e === 0x6e) bytes.push(10);
          else if (e === 0x72) bytes.push(13);
          else if (e === 0x74) bytes.push(9);
          else if (e === 0x62) bytes.push(8);
          else if (e === 0x66) bytes.push(12);
          else if (e >= 48 && e <= 55) {
            let v = e - 48;
            for (let k = 0; k < 2 && b[i] >= 48 && b[i] <= 55; k++) v = v * 8 + (b[i++] - 48);
            bytes.push(v & 255);
          } else if (e === 13) {
            if (b[i] === 10) i++;
          } else if (e !== 10) bytes.push(e);
        } else if (ch === 0x28) {
          depth++;
          bytes.push(ch);
        } else if (ch === 0x29) {
          if (--depth) bytes.push(ch);
        } else bytes.push(ch);
      }
      parts.push(bytes);
    } else if (c === 0x3c) {
      const bytes: number[] = [];
      let half = -1;
      for (i++; i < to && b[i] !== 0x3e; i++) {
        const d = b[i];
        const v = d >= 48 && d <= 57 ? d - 48 : d >= 65 && d <= 70 ? d - 55 : d >= 97 && d <= 102 ? d - 87 : -1;
        if (v < 0) continue;
        if (half < 0) half = v;
        else {
          bytes.push(half * 16 + v);
          half = -1;
        }
      }
      if (half >= 0) bytes.push(half * 16);
      i++;
      parts.push(bytes);
    } else if ((c >= 48 && c <= 57) || c === 0x2d || c === 0x2b || c === 0x2e) {
      let j = i + 1;
      while (j < to && REGULAR[b[j]]) j++;
      parts.push(readNumber(b, i, j));
      i = j;
    } else i++;
  }
  // The two numbers of a " are spacings, not movements.
  return op === '"' ? parts.slice(2) : parts;
}

// Fonts: only as much as is needed to know how far a piece of text reaches,
// and to read it out for an example.

interface FontInfo {
  /** Two bytes to a character rather than one. */
  two: boolean;
  /** A character's width in thousandths of the font size; null when the file does not give the widths. */
  width: ((code: number) => number) | null;
  /** Where its text lies is not worked out: it is written downwards, or its glyphs are drawings of any size. */
  unplaced: boolean;
  /** Its glyphs are drawings of the file's own, which the render mode does not make invisible. */
  drawn: boolean;
  object: Obj;
  unicode?: Map<number, string> | null;
}

const STANDARD = new Set([
  "Helvetica", "Helvetica-Bold", "Helvetica-Oblique", "Helvetica-BoldOblique", "Times-Roman", "Times-Bold", "Times-Italic", "Times-BoldItalic",
  "Courier", "Courier-Bold", "Courier-Oblique", "Courier-BoldOblique",
]);
const CP1252 = "\u{20ac}\u{81}\u{201a}\u{192}\u{201e}\u{2026}\u{2020}\u{2021}\u{2c6}\u{2030}\u{160}\u{2039}\u{152}\u{8d}\u{17d}\u{8f}\u{90}\u{2018}\u{2019}\u{201c}\u{201d}\u{2022}\u{2013}\u{2014}\u{2dc}\u{2122}\u{161}\u{203a}\u{153}\u{9d}\u{17e}\u{178}";
const latinChar = (code: number) => (code >= 0x80 && code <= 0x9f ? CP1252[code - 0x80] : String.fromCharCode(code));
const standardWidths = new Map<string, number[] | null>();

/** The widths of one of the standard fonts, which a file need not give; by MuPDF's own copy of the font. */
function standardFont(base: string): number[] | null {
  if (!mupdf || !STANDARD.has(base)) return null;
  let table = standardWidths.get(base);
  if (table === undefined) {
    table = null;
    try {
      const font = new mupdf.Font(base);
      table = [];
      for (let code = 0; code < 256; code++) table.push(font.advanceGlyph(font.encodeCharacter(latinChar(code).codePointAt(0)!), 0) * 1000);
      font.destroy();
    } catch {
      table = null;
    }
    standardWidths.set(base, table);
  }
  return table;
}

function fontInfo(S: Scan, resources: Obj, name: string): FontInfo | null {
  let font: Obj;
  try {
    font = resources.get("Font", name);
  } catch {
    return null;
  }
  if (!font.isDictionary()) return null;
  const id = idOf(font);
  const had = id ? S.fonts.get(id) : undefined;
  if (had) return had;
  const info: FontInfo = { two: false, width: null, unplaced: false, drawn: false, object: font };
  const subtype = nameOf(font.get("Subtype"));
  const encoding = font.get("Encoding");
  if (subtype === "Type0") {
    info.two = true;
    const map = nameOf(encoding);
    info.unplaced = /-V$/.test(map) || (encoding.isStream() && numberOf(encoding.get("WMode")) === 1);
    const descendant = font.get("DescendantFonts", 0);
    if (/^Identity-[HV]$/.test(map) && descendant.isDictionary()) {
      const usual = numberOf(descendant.get("DW"), 1000);
      const widths = new Map<number, number>();
      const w = descendant.get("W");
      if (w.isArray()) {
        for (let i = 0; i + 1 < w.length; ) {
          const first = numberOf(w.get(i));
          const next = w.get(i + 1);
          if (next.isArray()) {
            for (let k = 0; k < next.length; k++) widths.set(first + k, numberOf(next.get(k)));
            i += 2;
          } else {
            const last = Math.min(numberOf(next), first + 65535);
            const width = numberOf(w.get(i + 2));
            for (let code = first; code <= last; code++) widths.set(code, width);
            i += 3;
          }
        }
      }
      info.width = (code) => widths.get(code) ?? usual;
    }
  } else if (subtype === "Type3") info.unplaced = info.drawn = true;
  else {
    const widths = font.get("Widths");
    if (widths.isArray()) {
      const first = numberOf(font.get("FirstChar"));
      const list = items(widths).map((n) => numberOf(n));
      const missing = numberOf(font.get("FontDescriptor", "MissingWidth"));
      info.width = (code) => list[code - first] ?? missing;
    } else if (encoding.isNull() || nameOf(encoding) === "WinAnsiEncoding") {
      const table = standardFont(nameOf(font.get("BaseFont")));
      if (table) info.width = (code) => table[code];
    }
  }
  if (id) S.fonts.set(id, info);
  return info;
}

interface TextState {
  size: number;
  /** Horizontal scaling, 1 for 100. */
  th: number;
  tc: number;
  tw: number;
}

/** How far a text-showing operator moves the text position, in text space; null when the widths are not known. */
function advance(parts: (number[] | number)[], font: FontInfo, t: TextState): number | null {
  if (!font.width) return null;
  let tx = 0;
  for (const part of parts) {
    if (typeof part === "number") {
      tx -= (part / 1000) * t.size * t.th;
      continue;
    }
    for (let i = 0; i < part.length; i += font.two ? 2 : 1) {
      const code = font.two ? part[i] * 256 + (part[i + 1] ?? 0) : part[i];
      tx += ((font.width(code) / 1000) * t.size + t.tc + (!font.two && code === 32 ? t.tw : 0)) * t.th;
    }
  }
  return Number.isFinite(tx) ? tx : null;
}

function unicodeMap(font: Obj): Map<number, string> | null {
  const stream = font.get("ToUnicode");
  if (!stream.isStream()) return null;
  let text: string;
  try {
    text = latin1(streamBytes(stream));
  } catch {
    return null;
  }
  const map = new Map<number, string>();
  const utf16 = (hex: string) => {
    let s = "";
    for (let i = 0; i + 4 <= hex.length; i += 4) s += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
    return s;
  };
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g)) map.set(parseInt(m[1], 16), utf16(m[2]));
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]*)>|\[([^\]]*)\])/g)) {
      const from = parseInt(m[1], 16);
      const to = Math.min(parseInt(m[2], 16), from + 65535);
      if (m[3] !== undefined) {
        const start = utf16(m[3]);
        if (!start) continue;
        for (let code = from; code <= to; code++) map.set(code, start.slice(0, -1) + String.fromCharCode(start.charCodeAt(start.length - 1) + code - from));
      } else {
        [...m[4].matchAll(/<([0-9a-fA-F]*)>/g)].forEach((d, k) => map.set(from + k, utf16(d[1])));
      }
    }
  }
  return map;
}

/** The text of a text-showing operator, as well as it can be read without drawing it. */
function readOut(parts: (number[] | number)[], font: FontInfo | null): string {
  if (!font) return "";
  if (font.unicode === undefined) font.unicode = unicodeMap(font.object);
  let text = "";
  for (const part of parts) {
    if (typeof part === "number") {
      if (part < -200) text += " ";
      continue;
    }
    for (let i = 0; i < part.length; i += font.two ? 2 : 1) {
      const code = font.two ? part[i] * 256 + (part[i + 1] ?? 0) : part[i];
      text += font.unicode?.get(code) ?? (font.two ? "" : latinChar(code));
    }
  }
  return text;
}

// Layers

interface Shown {
  state: "on" | "off" | "unknown";
  /** The groups that are off and make it hidden. */
  offs: number[];
}
const ON: Shown = { state: "on", offs: [] };
const UNKNOWN: Shown = { state: "unknown", offs: [] };

/** The default configuration's say on each group. */
function layerSetup(ctx: Ctx) {
  const properties = ctx.root.get("OCProperties");
  const config = properties.isDictionary() ? properties.get("D") : properties;
  const list = (key: string) => new Set(config.isDictionary() ? items(config.get(key)).map(idOf).filter(Boolean) : []);
  const off = list("OFF");
  const on = list("ON");
  const baseOff = config.isDictionary() && nameOf(config.get("BaseState")) === "OFF";
  const groups = properties.isDictionary() ? items(properties.get("OCGs")).filter((g) => g.isDictionary() && idOf(g)) : [];
  return { has: properties.isDictionary(), groups, isOff: (id: number) => (baseOff ? !on.has(id) : off.has(id)) };
}

function shown(S: Scan, object: Obj): Shown {
  if (!S.layers.has || !object.isDictionary()) return ON;
  const id = idOf(object);
  const had = id ? S.shown.get(id) : undefined;
  if (had) return had;
  const offs = new Set<number>();
  /** Whether a group is on; null when it is not a group. */
  const groupOn = (group: Obj): boolean | null => {
    const gid = idOf(group);
    if (!group.isDictionary() || !gid || nameOf(group.get("Type")) === "OCMD") return null;
    if (!S.layers.isOff(gid)) return true;
    offs.add(gid);
    return false;
  };
  const expression = (e: Obj, depth: number): boolean | null => {
    if (!e.isArray()) return groupOn(e);
    if (depth > 16 || e.length < 2) return null;
    const values = items(e).slice(1).map((operand) => expression(operand, depth + 1));
    switch (nameOf(e.get(0))) {
      case "Not":
        return values.length === 1 && values[0] !== null ? !values[0] : null;
      case "And":
        return values.includes(false) ? false : values.includes(null) ? null : true;
      case "Or":
        return values.includes(true) ? true : values.includes(null) ? null : false;
    }
    return null;
  };
  const rule = nameOf(object.get("Type")) === "OCMD";
  if (rule && id) S.rules.set(id, object);
  let visible: boolean | null;
  if (!rule) visible = groupOn(object);
  else if (object.get("VE").isArray()) visible = expression(object.get("VE"), 0);
  else {
    const members = object.get("OCGs");
    const states = (members.isArray() ? items(members) : [members]).filter((m) => m.isDictionary()).map(groupOn);
    if (states.includes(null)) visible = null;
    else if (!states.length) visible = true;
    else {
      const policy = nameOf(object.get("P")) || "AnyOn";
      visible = policy === "AnyOn" ? states.includes(true) : policy === "AllOn" ? !states.includes(false) : policy === "AnyOff" ? states.includes(false) : policy === "AllOff" ? !states.includes(true) : null;
    }
  }
  const result: Shown = visible === null ? UNKNOWN : visible ? ON : { state: "off", offs: [...offs] };
  if (id) S.shown.set(id, result);
  return result;
}

// What a reading of content finds

interface Splice {
  s: number;
  e: number;
  text: string;
}

const INVISIBLE = 0, CLIP_MODE = 1, OUTSIDE = 2, CLIPPED = 3;

/** A text-showing operator that is to go. */
interface Cut extends Splice, TextState {
  /** What stays of it: a line move for ' and ". */
  pre: string;
  op: string;
  opAt: number;
  /** Text that stays follows on the same line: it has to be moved to where it was. */
  need: boolean;
  /** Inside a hidden layer rather than hidden text. */
  layer: boolean;
  why: number;
  /** Drawn in render mode 7, and something was painted through it: it shows. */
  used: boolean;
  /** Cannot be taken out without moving visible text. */
  left: boolean;
  /** Hidden whatever state the content is drawn in. */
  own: boolean;
  font: string;
  sample: string | null;
}

interface DoUse {
  /** Where the XObject's name is written. */
  s: number;
  e: number;
  form: FormScan;
}

interface StreamScan {
  hits: Cut[];
  layer: Splice[];
  dos: DoUse[];
  /** The part of the page the largest picture covers, 0 to 1. */
  image: number;
  /** For each piece of hidden layer content, the groups that hide it. */
  pieces: number[][];
  undecided: number;
}

interface FormScan {
  id: number;
  object: Obj;
  src: Uint8Array;
  resources: Obj;
  resourcesId: string;
  scan: StreamScan;
  /** Totals, with the forms drawn inside it. */
  all: number;
  go: number;
  invisible: number;
  layerSplices: number;
  pieces: number[][];
  undecided: number;
  image: number;
  /** What is hidden in it depends on the state it is drawn in. */
  dependent: boolean;
}

interface PageScan {
  index: number;
  segments: { object: Obj; id: number; at: number; s: number; e: number }[];
  /** Kept only when something on the page can change. */
  src: Uint8Array | null;
  resources: Obj;
  resourcesId: string;
  scan: StreamScan;
  appearances: FormScan[];
  all: number;
  go: number;
  scanLike: boolean;
  hiddenAnnots: Set<number>;
}

interface Scan {
  ctx: Ctx;
  layers: ReturnType<typeof layerSetup>;
  crop: Box;
  cropKey: string;
  page: number;
  /** Reading an annotation's appearance: only layers are looked for. */
  noText: boolean;
  forms: Map<string, FormScan>;
  active: Set<number>;
  fonts: Map<number, FontInfo>;
  xobjects: Map<number, { kind: string; shown: Shown | null }>;
  shown: Map<number, Shown>;
  /** The membership dictionaries met. */
  rules: Map<number, Obj>;
  /** Objects with /OC of their own. */
  marked: Map<number, Obj>;
  keptNames: Set<string>;
  goneNames: Map<string, { dict: Obj; name: string }>;
  use: Map<number, { pieces: number; pages: Set<number> }>;
  undecided: number;
  shifted: number;
  unread: number[];
  samples: { page: number; why: number; text: string }[];
  budget: number;
  contentUse: Map<number, number>;
  pages: PageScan[];
}

interface G extends TextState {
  ctm: Mat;
  clip: Box | null;
  tr: number;
  /** The render mode was set in this content, not come by from what draws it. */
  trOwn: boolean;
  tl: number;
  rise: number;
  font: string;
  /** Text in render mode 7 that the clip in effect was made from. */
  clipTexts: Cut[] | null;
}

function readContent(S: Scan, src: Uint8Array, resources: Obj, resourcesId: string, start: G): StreamScan {
  const out: StreamScan = { hits: [], layer: [], dos: [], image: 0, pieces: [], undecided: 0 };
  const n = src.length;
  let g = start;
  const saved: G[] = [];
  const st = new Float64Array(16);
  let sp = 0;
  let i = 0;
  let first = -1;
  let nameS = -1, nameE = -1, name2S = -1, name2E = -1;
  let arrayDepth = 0;
  let arrayAbs = 0;
  // Text object
  let tm = IDENTITY;
  let lm = IDENTITY;
  /** How far text shown since the line began may have moved the position, forwards and backwards: generous. */
  let drift = 0;
  let driftBack = 0;
  let pending: Cut[] = [];
  let mode7: Cut[] = [];
  const cuts: Cut[] = [];
  // Path
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  let pathStart = -1;
  let clipPending = false;
  // Marked content
  const sections: boolean[] = [];
  let hiddenDepth = 0;
  let hiddenStart = 0;
  let inlineStart = -1;
  let xobjectsKey: string | null = null;

  const point = (x: number, y: number) => {
    const px = g.ctm[0] * x + g.ctm[2] * y + g.ctm[4];
    const py = g.ctm[1] * x + g.ctm[3] * y + g.ctm[5];
    if (px < x0) x0 = px;
    if (px > x1) x1 = px;
    if (py < y0) y0 = py;
    if (py > y1) y1 = py;
  };
  const build = (at: number) => {
    if (pathStart < 0) pathStart = first >= 0 ? first : at;
  };
  const painted = () => {
    if (!g.clipTexts) return;
    for (const c of g.clipTexts) c.used = true;
    g.clipTexts = null;
  };
  const endPath = (paints: boolean, at: number, end: number) => {
    if (clipPending) g.clip = intersect(g.clip, x0 <= x1 ? [x0, y0, x1, y1] : [0, 0, 0, 0]);
    if (paints) {
      if (hiddenDepth === 0) painted();
      else if (!clipPending && pathStart >= hiddenStart) out.layer.push({ s: pathStart, e: end, text: "" });
      else out.layer.push({ s: at, e: end, text: "n" });
    }
    x0 = y0 = Infinity;
    x1 = y1 = -Infinity;
    pathStart = -1;
    clipPending = false;
  };
  const moveLine = (tx: number, ty: number) => {
    lm = mul([1, 0, 0, 1, tx, ty], lm);
    tm = lm;
    drift = driftBack = 0;
    pending = [];
  };
  const picture = (ctm: Mat) => {
    const box = intersect(S.crop, boxThrough([0, 0, 1, 1], ctm));
    const whole = (S.crop[2] - S.crop[0]) * (S.crop[3] - S.crop[1]);
    if (whole > 0) out.image = Math.max(out.image, ((box[2] - box[0]) * (box[3] - box[1])) / whole);
  };

  /** Why the text about to be shown cannot be seen from where it lies, or -1. */
  const hiddenByPlace = (at: number, op: string): number => {
    const clip = g.clip;
    if (!clip) return -1;
    const m = mul(tm, g.ctm);
    if (m[4] > clip[0] && m[4] < clip[2] && m[5] > clip[1] && m[5] < clip[3]) return -1;
    const font = fontInfo(S, resources, g.font);
    if (!font || font.unplaced) return -1;
    const parts = readShow(src, first >= 0 ? first : at, at, op);
    const exact = advance(parts, font, g);
    const em = Math.abs(g.size * g.th);
    let glyphs = 0;
    let moved = 0;
    for (const part of parts) {
      if (typeof part === "number") moved += Math.abs((part / 1000) * g.size * g.th);
      else glyphs += font.two ? part.length / 2 : part.length;
    }
    const reach = exact !== null ? Math.abs(exact) : glyphs * (em * (font.two ? 2 : 1.2) + Math.abs(g.tc * g.th) + Math.abs(g.tw * g.th));
    const back = driftBack + (exact !== null && exact < 0 ? reach : 0) + moved + em * 0.5;
    const forward = drift + (exact !== null && exact < 0 ? 0 : reach) + moved + em * 0.5;
    const up = Math.abs(g.size) * 1.3;
    const box = boxThrough([-back, g.rise - up, forward, g.rise + up], m);
    if (!outside(box, clip)) return -1;
    return outside(box, S.crop) ? OUTSIDE : CLIPPED;
  };

  const show = (op: string, at: number, end: number, pre: string) => {
    const s = first >= 0 ? first : at;
    const inLayer = hiddenDepth > 0;
    let why = -1;
    if (!inLayer && !S.noText) {
      if (g.tr !== 3 && g.tr !== 7) why = hiddenByPlace(at, op);
      // (The render mode means nothing to a font whose glyphs are drawings: they show.)
      else if (!fontInfo(S, resources, g.font)?.drawn) why = g.tr === 3 ? INVISIBLE : CLIP_MODE;
    }
    if (!inLayer && why < 0) {
      for (const c of pending) c.need = true;
      pending = [];
      painted();
    } else if (readShow(src, s, at, op).some((part) => typeof part !== "number" && part.length > 0)) {
      // (An operator that shows no characters, such as a TJ that only moves, is not text.)
      const c: Cut = {
        s, e: end, text: "", pre, op, opAt: at, need: false, layer: inLayer, why, used: false, left: false,
        own: inLayer || ((why === INVISIBLE || why === CLIP_MODE) && g.trOwn),
        font: g.font, size: g.size, th: g.th, tc: g.tc, tw: g.tw, sample: null,
      };
      if (why === CLIP_MODE) {
        // It may turn out to show, and then what was cut before it has to keep its width.
        for (const p of pending) p.need = true;
        pending = [c];
        mode7.push(c);
      } else pending.push(c);
      if (!inLayer && S.budget > 0) {
        S.budget--;
        c.sample = readOut(readShow(src, s, at, op), fontInfo(S, resources, g.font));
      }
      cuts.push(c);
    }
    const spacing = (at - s) * (Math.abs(g.tc) + Math.abs(g.tw)) * Math.abs(g.th) + (arrayAbs / 1000) * Math.abs(g.size * g.th);
    drift += (at - s) * Math.abs(g.size * g.th) * 2 + spacing;
    driftBack += spacing;
  };

  const draw = (at: number, end: number) => {
    const s = first >= 0 ? first : at;
    if (nameS < 0) return;
    const name = unescapeName(latin1(src, nameS + 1, nameE));
    let dict: Obj | null = null;
    let x: Obj | null = null;
    try {
      dict = resources.get("XObject");
      x = dict.isDictionary() ? dict.get(name) : null;
    } catch {
      // A name that cannot be looked up draws nothing that can be followed.
    }
    if (xobjectsKey === null) xobjectsKey = dict && idOf(dict) ? "x" + idOf(dict) : resourcesId;
    const key = xobjectsKey + "/" + name;
    const id = x ? idOf(x) : 0;
    let info = id ? S.xobjects.get(id) : undefined;
    if (!info && x && x.isStream()) {
      const oc = x.get("OC");
      info = { kind: nameOf(x.get("Subtype")), shown: oc.isNull() ? null : shown(S, oc) };
      if (id) {
        S.xobjects.set(id, info);
        if (!oc.isNull()) S.marked.set(id, x);
      }
    }
    const hide = info?.shown?.state === "off";
    if (hiddenDepth > 0 || hide) {
      out.layer.push({ s, e: end, text: "" });
      if (dict) S.goneNames.set(key, { dict, name });
      if (hide && hiddenDepth === 0) out.pieces.push(info!.shown!.offs);
      return;
    }
    S.keptNames.add(key);
    painted();
    if (!info || !x) return;
    if (info.shown?.state === "unknown") out.undecided++;
    if (info.kind === "Image") return picture(g.ctm);
    if (info.kind !== "Form" || !id) return;
    const matrix = x.get("Matrix");
    const ctm = matrix.isArray() && matrix.length >= 6 ? mul([0, 1, 2, 3, 4, 5].map((k) => numberOf(matrix.get(k))), g.ctm) : g.ctm;
    const bbox = x.get("BBox");
    const clip = bbox.isArray() && bbox.length >= 4 ? intersect(g.clip, boxThrough([0, 1, 2, 3].map((k) => numberOf(bbox.get(k))), ctm)) : g.clip;
    const form = readForm(S, x, { ...g, ctm, clip, trOwn: false, clipTexts: null }, resources, resourcesId);
    if (!form) return;
    out.dos.push({ s: nameS, e: nameE, form });
    out.image = Math.max(out.image, form.image);
  };

  while (i < n) {
    const c = src[i];
    if (WHITE[c]) {
      i++;
      continue;
    }
    if (c === 0x25) {
      while (i < n && src[i] !== 10 && src[i] !== 13) i++;
      continue;
    }
    const at = i;
    if (c === 0x28) {
      i = skipString(src, i);
      if (first < 0) first = at;
      continue;
    }
    if (c === 0x3c) {
      if (src[i + 1] === 0x3c) i = skipDictionary(src, i);
      else {
        while (i < n && src[i] !== 0x3e) i++;
        i++;
      }
      if (first < 0) first = at;
      continue;
    }
    if (c === 0x5b) {
      arrayDepth++;
      i++;
      if (first < 0) first = at;
      continue;
    }
    if (c === 0x5d) {
      if (arrayDepth) arrayDepth--;
      i++;
      continue;
    }
    if (c === 0x2f) {
      i++;
      while (i < n && REGULAR[src[i]]) i++;
      if (!arrayDepth) {
        name2S = nameS;
        name2E = nameE;
        nameS = at;
        nameE = i;
      }
      if (first < 0) first = at;
      continue;
    }
    if (!REGULAR[c]) {
      i++;
      continue;
    }
    i++;
    while (i < n && REGULAR[src[i]]) i++;
    if ((c >= 48 && c <= 57) || c === 0x2d || c === 0x2b || c === 0x2e) {
      const value = readNumber(src, at, i);
      if (arrayDepth) arrayAbs += Math.abs(value);
      else if (sp < 16) st[sp++] = value;
      else {
        st.copyWithin(0, 1);
        st[15] = value;
      }
      if (first < 0) first = at;
      continue;
    }
    if (arrayDepth) continue;
    const op = latin1(src, at, i);
    if (op === "true" || op === "false" || op === "null") {
      if (first < 0) first = at;
      continue;
    }
    const end = i;
    switch (op) {
      case "q":
        saved.push({ ...g });
        break;
      case "Q":
        if (saved.length) g = saved.pop()!;
        break;
      case "cm":
        if (sp >= 6) g.ctm = mul([st[sp - 6], st[sp - 5], st[sp - 4], st[sp - 3], st[sp - 2], st[sp - 1]], g.ctm);
        break;
      case "m":
      case "l":
        build(at);
        if (sp >= 2) point(st[sp - 2], st[sp - 1]);
        break;
      case "c":
        build(at);
        if (sp >= 6) {
          point(st[sp - 6], st[sp - 5]);
          point(st[sp - 4], st[sp - 3]);
          point(st[sp - 2], st[sp - 1]);
        }
        break;
      case "v":
      case "y":
        build(at);
        if (sp >= 4) {
          point(st[sp - 4], st[sp - 3]);
          point(st[sp - 2], st[sp - 1]);
        }
        break;
      case "re":
        build(at);
        if (sp >= 4) {
          const [x, y, w, h] = [st[sp - 4], st[sp - 3], st[sp - 2], st[sp - 1]];
          point(x, y);
          point(x + w, y);
          point(x, y + h);
          point(x + w, y + h);
        }
        break;
      case "h":
        build(at);
        break;
      case "W":
      case "W*":
        clipPending = true;
        break;
      case "n":
        endPath(false, at, end);
        break;
      case "S": case "s": case "f": case "F": case "f*": case "B": case "B*": case "b": case "b*":
        endPath(true, at, end);
        break;
      case "sh":
        if (hiddenDepth > 0) out.layer.push({ s: first >= 0 ? first : at, e: end, text: "" });
        else painted();
        break;
      case "Do":
        draw(at, end);
        break;
      case "BI":
        inlineStart = at;
        break;
      case "ID": {
        // One white-space character, then the data. Its length is known when it is not compressed.
        let p = i + (src[i] === 13 && src[i + 1] === 10 ? 2 : 1);
        const length = inlineLength(latin1(src, inlineStart >= 0 ? inlineStart + 2 : at, at));
        if (length !== null) {
          let q = p + length;
          while (q < n && WHITE[src[q]]) q++;
          if (src[q] === 0x45 && src[q + 1] === 0x49 && (q + 2 >= n || !REGULAR[src[q + 2]])) p = q;
        }
        // Otherwise it ends at an EI that stands alone and is followed by what looks like content, not more data.
        for (; p < n; p++) {
          if (src[p] !== 0x45 || src[p + 1] !== 0x49 || !WHITE[src[p - 1]] || (p + 2 < n && !WHITE[src[p + 2]])) continue;
          let plain = true;
          for (let k = p + 2; k < Math.min(n, p + 14) && plain; k++) plain = WHITE[src[k]] === 1 || (src[k] >= 0x20 && src[k] < 0x7f);
          if (plain) break;
        }
        i = Math.min(n, p + 2);
        if (hiddenDepth > 0) out.layer.push({ s: inlineStart >= 0 ? inlineStart : at, e: i, text: "" });
        else {
          painted();
          picture(g.ctm);
        }
        inlineStart = -1;
        break;
      }
      case "BT":
        tm = lm = IDENTITY;
        drift = driftBack = 0;
        pending = [];
        break;
      case "ET":
        if (mode7.length) {
          g.clipTexts = (g.clipTexts ?? []).concat(mode7);
          mode7 = [];
        }
        pending = [];
        break;
      case "Tf":
        if (nameS >= 0) g.font = unescapeName(latin1(src, nameS + 1, nameE));
        if (sp >= 1) g.size = st[sp - 1];
        break;
      case "Tc":
        if (sp >= 1) g.tc = st[sp - 1];
        break;
      case "Tw":
        if (sp >= 1) g.tw = st[sp - 1];
        break;
      case "Tz":
        if (sp >= 1) g.th = st[sp - 1] / 100;
        break;
      case "TL":
        if (sp >= 1) g.tl = st[sp - 1];
        break;
      case "Ts":
        if (sp >= 1) g.rise = st[sp - 1];
        break;
      case "Tr":
        if (sp >= 1) {
          g.tr = Math.round(st[sp - 1]);
          g.trOwn = true;
        }
        break;
      case "Td":
        if (sp >= 2) moveLine(st[sp - 2], st[sp - 1]);
        break;
      case "TD":
        if (sp >= 2) {
          g.tl = -st[sp - 1];
          moveLine(st[sp - 2], st[sp - 1]);
        }
        break;
      case "Tm":
        if (sp >= 6) {
          lm = [st[sp - 6], st[sp - 5], st[sp - 4], st[sp - 3], st[sp - 2], st[sp - 1]];
          tm = lm;
          drift = driftBack = 0;
          pending = [];
        }
        break;
      case "T*":
        moveLine(0, -g.tl);
        break;
      case "Tj":
      case "TJ":
        show(op, at, end, "");
        break;
      case "'":
        moveLine(0, -g.tl);
        show(op, at, end, "T*");
        break;
      case '"':
        if (sp >= 2) {
          g.tw = st[sp - 2];
          g.tc = st[sp - 1];
        }
        moveLine(0, -g.tl);
        show(op, at, end, sp >= 2 ? written(st[sp - 2]) + " Tw " + written(st[sp - 1]) + " Tc T*" : "T*");
        break;
      case "BDC": {
        let hide = false;
        if (S.layers.has && name2S >= 0 && nameS >= 0 && latin1(src, name2S, name2E) === "/OC") {
          let property: Obj | null = null;
          try {
            property = resources.get("Properties", unescapeName(latin1(src, nameS + 1, nameE)));
          } catch {
            // Then it names nothing.
          }
          const state = property ? shown(S, property) : ON;
          hide = state.state === "off";
          if (hide && hiddenDepth === 0) out.pieces.push(state.offs);
          if (state.state === "unknown") out.undecided++;
        }
        sections.push(hide);
        if (hide && hiddenDepth++ === 0) hiddenStart = end;
        break;
      }
      case "BMC":
        sections.push(false);
        break;
      case "EMC":
        if (sections.pop()) hiddenDepth--;
        break;
    }
    sp = 0;
    first = -1;
    nameS = nameE = name2S = name2E = -1;
    arrayAbs = 0;
  }

  for (const c of cuts) {
    if (c.why === CLIP_MODE && c.used) continue;
    let text = c.pre;
    if (c.need) {
      const font = fontInfo(S, resources, c.font);
      const tx = font ? advance(readShow(src, c.s, c.opAt, c.op), font, c) : null;
      const unit = c.size * c.th;
      if (tx === null || (tx !== 0 && !unit)) {
        // Its width is not known, so the text after it cannot be kept in place.
        if (c.layer) S.shifted++;
        else c.left = true;
      } else if (tx !== 0) text += (text ? " " : "") + "[" + written((-tx * 1000) / unit) + "] TJ";
    }
    c.text = text;
    if (c.layer) out.layer.push(c);
    else {
      out.hits.push(c);
      if (c.sample !== null) S.samples.push({ page: S.page, why: c.why, text: c.sample });
    }
  }
  return out;
}

/** Read a form XObject as drawn in a given state; the same form in the same state is read once. */
function readForm(S: Scan, x: Obj, g: G, parentResources: Obj, parentId: string): FormScan | null {
  const id = idOf(x);
  if (!id || S.active.has(id) || S.active.size >= 12) return null;
  const round = (v: number) => Math.round(v * 1000) / 1000;
  const key = [id, g.tr, g.ctm.map(round), g.clip ? g.clip.map(round) : "", S.cropKey, S.noText ? 1 : 0].join("|");
  const had = S.forms.get(key);
  if (had) return had;
  let src: Uint8Array;
  try {
    src = streamBytes(x);
  } catch {
    return null;
  }
  const own = x.get("Resources");
  const resources = own.isDictionary() ? own : parentResources;
  const resourcesId = own.isDictionary() ? (idOf(own) ? "o" + idOf(own) : "f" + id) : parentId;
  S.active.add(id);
  let scan: StreamScan;
  try {
    scan = readContent(S, src, resources, resourcesId, g);
  } finally {
    S.active.delete(id);
  }
  const form: FormScan = {
    id, object: x, src, resources, resourcesId, scan,
    all: scan.hits.length,
    go: scan.hits.filter((h) => !h.left).length,
    invisible: scan.hits.filter((h) => h.why === INVISIBLE).length,
    layerSplices: scan.layer.length,
    pieces: scan.pieces.slice(),
    undecided: scan.undecided,
    image: scan.image,
    dependent: scan.hits.some((h) => !h.own),
  };
  for (const { form: inner } of scan.dos) {
    form.all += inner.all;
    form.go += inner.go;
    form.invisible += inner.invisible;
    form.layerSplices += inner.layerSplices;
    form.pieces.push(...inner.pieces);
    form.undecided += inner.undecided;
    form.dependent ||= inner.dependent;
  }
  S.forms.set(key, form);
  return form;
}

function cropOf(page: Obj): Box {
  const box = (name: string): Box | null => {
    const value = page.getInheritable(name);
    if (!value.isArray() || value.length < 4) return null;
    const v = [0, 1, 2, 3].map((k) => numberOf(value.get(k)));
    return [Math.min(v[0], v[2]), Math.min(v[1], v[3]), Math.max(v[0], v[2]), Math.max(v[1], v[3])];
  };
  const media = box("MediaBox") ?? [0, 0, 612, 792];
  const crop = box("CropBox");
  if (!crop) return media;
  const both = intersect(media, crop);
  return both[2] > both[0] ? both : media;
}

/** A name for the page's resources that is the same for every page that shares them. */
function resourcesKey(page: Obj, resources: Obj): string {
  if (idOf(resources)) return "o" + idOf(resources);
  let node = page;
  for (let depth = 0; depth < MAX_DEPTH && node.get("Resources").isNull() && node.get("Parent").isDictionary(); depth++) node = node.get("Parent");
  return "n" + idOf(node);
}

const FRESH: G = { ctm: IDENTITY, clip: null, tr: 0, trOwn: true, tl: 0, rise: 0, font: "", clipTexts: null, size: 0, th: 1, tc: 0, tw: 0 };

function readPages(ctx: Ctx, onPage?: Progress): Scan {
  const S: Scan = {
    ctx, layers: layerSetup(ctx), crop: [0, 0, 0, 0], cropKey: "", page: 0, noText: false,
    forms: new Map(), active: new Set(), fonts: new Map(), xobjects: new Map(), shown: new Map(), rules: new Map(), marked: new Map(),
    keptNames: new Set(), goneNames: new Map(), use: new Map(), undecided: 0, shifted: 0, unread: [], samples: [], budget: 12,
    contentUse: new Map(), pages: [],
  };
  const total = ctx.pages.length;
  ctx.pages.forEach((page, index) => {
    S.page = index;
    S.crop = cropOf(page);
    S.cropKey = S.crop.join(",");
    const resources = page.getInheritable("Resources");
    const P: PageScan = {
      index, segments: [], src: null, resources, resourcesId: resourcesKey(page, resources),
      scan: { hits: [], layer: [], dos: [], image: 0, pieces: [], undecided: 0 },
      appearances: [], all: 0, go: 0, scanLike: false, hiddenAnnots: new Set(),
    };
    S.pages.push(P);
    try {
      const contents = page.get("Contents");
      const chunks: Uint8Array[] = [];
      let length = 0;
      (contents.isArray() ? items(contents) : [contents]).forEach((stream, at) => {
        if (!stream.isStream()) return;
        const bytes = streamBytes(stream);
        const id = idOf(stream);
        P.segments.push({ object: stream, id, at, s: length, e: length + bytes.length });
        S.contentUse.set(id, (S.contentUse.get(id) ?? 0) + 1);
        chunks.push(bytes);
        length += bytes.length + 1;
      });
      const src = new Uint8Array(length).fill(10);
      chunks.forEach((bytes, k) => src.set(bytes, P.segments[k].s));
      const scan = readContent(S, src, resources, P.resourcesId, { ...FRESH, clip: S.crop });
      // What reaches from one of the page's streams into the next is left alone.
      const within = (p: Splice) => P.segments.some((segment) => p.s >= segment.s && p.e <= segment.e);
      for (const hit of scan.hits) if (!within(hit)) hit.left = true;
      const before = scan.layer.length;
      scan.layer = scan.layer.filter(within);
      scan.undecided += before - scan.layer.length;
      P.scan = scan;
      if (S.layers.has) {
        for (const annot of annotsOn(page)) {
          const oc = annot.get("OC");
          const state = oc.isNull() ? ON : shown(S, oc);
          if (!oc.isNull() && idOf(annot)) S.marked.set(idOf(annot), annot);
          if (state.state === "off" && idOf(annot)) {
            P.hiddenAnnots.add(idOf(annot));
            scan.pieces.push(state.offs);
            continue;
          }
          if (state.state === "unknown") scan.undecided++;
          S.noText = true;
          try {
            const looks = annot.get("AP");
            for (const key of looks.isDictionary() ? ["N", "R", "D"] : []) {
              const look = looks.get(key);
              const streams = look.isStream() ? [look] : look.isDictionary() ? keysOf(look).map((k) => look.get(k)) : [];
              for (const stream of streams) {
                if (!stream.isStream()) continue;
                const form = readForm(S, stream, { ...FRESH }, resources, P.resourcesId);
                if (form) P.appearances.push(form);
              }
            }
          } finally {
            S.noText = false;
          }
        }
      }
      let invisible = scan.hits.filter((h) => h.why === INVISIBLE).length;
      let changes = scan.layer.length + P.hiddenAnnots.size;
      let undecided = scan.undecided;
      const pieces = scan.pieces.slice();
      P.all = scan.hits.length;
      P.go = scan.hits.filter((h) => !h.left).length;
      for (const form of [...scan.dos.map((d) => d.form), ...P.appearances]) {
        P.all += form.all;
        P.go += form.go;
        invisible += form.invisible;
        changes += form.layerSplices;
        undecided += form.undecided;
        pieces.push(...form.pieces);
      }
      P.scanLike = invisible > 0 && scan.image >= 0.7;
      S.undecided += undecided;
      for (const offs of pieces) {
        for (const id of offs.length ? offs : [0]) {
          let use = S.use.get(id);
          if (!use) S.use.set(id, (use = { pieces: 0, pages: new Set() }));
          use.pieces++;
          use.pages.add(index);
        }
      }
      if (P.go || changes) P.src = src;
    } catch {
      S.unread.push(index);
    }
    onPage?.(index + 1, total);
  });
  return S;
}

function assemble(src: Uint8Array, splices: Splice[]): Uint8Array {
  const sorted = splices.slice().sort((a, b) => a.s - b.s || a.e - b.e);
  const parts: Uint8Array[] = [];
  let at = 0;
  let length = 0;
  const add = (bytes: Uint8Array) => {
    parts.push(bytes);
    length += bytes.length;
  };
  for (const splice of sorted) {
    if (splice.s < at) continue;
    add(src.subarray(at, splice.s));
    const text = new Uint8Array(splice.text.length);
    for (let k = 0; k < text.length; k++) text[k] = splice.text.charCodeAt(k);
    add(text);
    at = splice.e;
  }
  add(src.subarray(at));
  const out = new Uint8Array(length);
  let to = 0;
  for (const part of parts) {
    out.set(part, to);
    to += part.length;
  }
  return out;
}

/** Take out of the content what was found: hidden text, the content of hidden layers, or both. */
function rewrite(S: Scan, text: boolean, layers: boolean): void {
  const doc = S.ctx.doc;
  const signatures = new Map<FormScan, string>();
  /** What would change in a form and in those it draws; empty when nothing. */
  const signature = (form: FormScan): string => {
    let sig = signatures.get(form);
    if (sig !== undefined) return sig;
    signatures.set(form, "");
    const own = [...(text ? form.scan.hits.filter((h) => !h.left) : []), ...(layers ? form.scan.layer : [])];
    const inner = form.scan.dos.map((d) => signature(d.form));
    sig = own.length || inner.some(Boolean) ? own.map((p) => p.s + ":" + p.e + ":" + p.text).join(",") + "[" + inner.join("|") + "]" : "";
    signatures.set(form, sig);
    return sig;
  };
  // Every way each form is drawn anywhere: a form is changed where it is only if all agree.
  const ways = new Map<number, Set<string>>();
  const visited = new Set<FormScan>();
  const note = (form: FormScan) => {
    if (!ways.has(form.id)) ways.set(form.id, new Set());
    ways.get(form.id)!.add(signature(form));
    if (visited.has(form)) return;
    visited.add(form);
    for (const d of form.scan.dos) note(d.form);
  };
  for (const P of S.pages) {
    for (const d of P.scan.dos) note(d.form);
    for (const form of P.appearances) note(form);
  }

  const done = new Set<number>();
  const copies = new Map<string, Obj>();
  const names = new Map<string, string>();
  let counter = 0;
  const nameFor = (resources: Obj, resourcesId: string, copy: Obj): string => {
    const dict = resources.get("XObject");
    const key = (idOf(dict) ? "x" + idOf(dict) : resourcesId) + "|" + idOf(copy);
    let name = names.get(key);
    if (name) return name;
    do name = "Sx" + counter++;
    while (!dict.get(name).isNull());
    dict.put(name, copy);
    names.set(key, name);
    return name;
  };
  const splicesOf = (scan: StreamScan, resources: Obj, resourcesId: string): Splice[] => {
    const splices: Splice[] = [];
    if (text) for (const hit of scan.hits) if (!hit.left) splices.push(hit);
    if (layers) splices.push(...scan.layer);
    for (const d of scan.dos) {
      const to = target(d.form);
      if (to) splices.push({ s: d.s, e: d.e, text: "/" + nameFor(resources, resourcesId, to) });
    }
    return splices;
  };
  const inPlace = (form: FormScan) => {
    if (done.has(form.id)) return;
    done.add(form.id);
    const splices = splicesOf(form.scan, form.resources, form.resourcesId);
    if (splices.length) form.object.writeStream(assemble(form.src, splices));
  };
  /** The form to draw instead of this one; null when it is the same one (changed where it is, or not at all). */
  function target(form: FormScan): Obj | null {
    const sig = signature(form);
    if (!sig) return null;
    if (!form.dependent && ways.get(form.id)!.size === 1) {
      inPlace(form);
      return null;
    }
    const key = form.id + "|" + sig;
    let copy = copies.get(key);
    if (!copy) {
      const made = doc.addStream(assemble(form.src, splicesOf(form.scan, form.resources, form.resourcesId)), {});
      form.object.forEach((value, k) => {
        if (!["Length", "Filter", "DecodeParms"].includes(String(k))) made.put(String(k), value);
      });
      copies.set(key, (copy = made));
    }
    return copy;
  }
  const copyOf = (stream: Obj, bytes: Uint8Array): Obj => {
    const made = doc.addStream(bytes, {});
    stream.forEach((value, k) => {
      if (!["Length", "Filter", "DecodeParms"].includes(String(k))) made.put(String(k), value);
    });
    return made;
  };

  for (const P of S.pages) {
    if (!P.src) continue;
    const page = S.ctx.pages[P.index];
    // An appearance belongs to its annotation: changed where it is.
    if (layers) for (const form of P.appearances) if (signature(form)) inPlace(form);
    const splices = splicesOf(P.scan, P.resources, P.resourcesId);
    const replaced = new Map<number, Obj>();
    for (const segment of P.segments) {
      const mine = splices.filter((p) => p.s >= segment.s && p.e <= segment.e).map((p) => ({ s: p.s - segment.s, e: p.e - segment.s, text: p.text }));
      if (!mine.length) continue;
      const bytes = assemble(P.src.subarray(segment.s, segment.e), mine);
      // A stream other pages draw too is theirs as it is.
      if (S.contentUse.get(segment.id) === 1) segment.object.writeStream(bytes);
      else replaced.set(segment.at, copyOf(segment.object, bytes));
    }
    if (replaced.size) {
      const contents = page.get("Contents");
      if (!contents.isArray()) page.put("Contents", replaced.get(0)!);
      else {
        const list = doc.newArray();
        items(contents).forEach((stream, at) => list.push(replaced.get(at) ?? stream));
        page.put("Contents", list);
      }
    }
    if (layers && P.hiddenAnnots.size) dropAnnots(S.ctx, page, (annot) => P.hiddenAnnots.has(idOf(annot)));
  }

  if (!layers) return;
  for (const object of S.marked.values()) if (isDict(object) && !object.get("OC").isNull()) object.delete("OC");
  // A picture or form that only a hidden layer drew is no longer named, so that a full save drops it.
  for (const [key, { dict, name }] of S.goneNames) if (!S.keptNames.has(key) && !dict.get(name).isNull()) dict.delete(name);
  // The groups and rules may still be named by marked content that stays: they keep nothing of what they said.
  for (const group of S.layers.groups) {
    for (const key of keysOf(group)) if (key !== "Type") group.delete(key);
    group.put("Name", doc.newString(""));
  }
  for (const rule of S.rules.values()) for (const key of keysOf(rule)) if (key !== "Type") rule.delete(key);
  S.ctx.root.delete("OCProperties");
}

function findHiddenText(S: Scan) {
  let count = 0;
  let left = 0;
  const pages: number[] = [];
  const scans: number[] = [];
  for (const P of S.pages) {
    if (!P.all) continue;
    count += P.all;
    left += P.all - P.go;
    pages.push(P.index);
    if (P.scanLike) scans.push(P.index);
  }
  const first: string[] = [];
  if (scans.length) first.push("Possibly scan search text (" + plural(scans.length, "page") + "). Without it, you cannot search the scan.");
  if (left) first.push(plural(left, "piece") + " of text will stay, because visible text is on the same line");
  if (S.unread.length) first.push(plural(S.unread.length, "page") + " that the program cannot read and did not examine");
  const reasons = ["invisible", "invisible", "outside the page", "cut off by a clip path"];
  const samples = S.samples.map((s) => "Page " + (s.page + 1) + ", " + reasons[s.why] + ": " + (s.text.trim() || "(text that the program cannot read)"));
  return { count, left, pages, examples: [...first, ...samples].slice(0, MAX_EXAMPLES) };
}

function findHiddenLayers(S: Scan) {
  const off = S.layers.groups.filter((group) => S.layers.isOff(idOf(group)));
  const pages = new Set<number>();
  for (const use of S.use.values()) for (const page of use.pages) pages.add(page);
  const lines: string[] = [];
  for (const group of off) {
    const use = S.use.get(idOf(group));
    lines.push(quoted(textOf(group.get("Name")) || "(no name)", 30) + ": " + (use ? plural(use.pieces, "piece") + " of content on " + plural(use.pages.size, "page") : "no content on the pages"));
  }
  const listed = new Set(off.map(idOf));
  let other = 0;
  for (const [id, use] of S.use) if (!listed.has(id)) other += use.pieces;
  if (other) lines.push(plural(other, "piece") + " of content that a layer rule hides");
  const tail: string[] = [];
  if (S.undecided) tail.push(plural(S.undecided, "piece") + " that the program cannot identify will stay and will show");
  tail.push("Then you cannot turn layers on or off. The remaining content always shows.");
  const examples = [...lines.slice(0, MAX_EXAMPLES - tail.length), ...tail];
  return { count: off.length || other, offered: off.length > 0 || other > 0, examples, pages };
}

// ---- Inspect and remove ----------------------------------------------------

/**
 * What the document carries that a reader does not see: one item for each
 * kind that has anything, in the order of HiddenKind. Changes nothing.
 * onPage is called as each page's content has been read.
 *
 * Some things are counted under two kinds, and go when either is removed: a
 * file pinned to a page is an attachment and a comment, a link that opens
 * another file is a link and a script, metadata on a page is metadata and a
 * leftover.
 */
export function inspect(doc: Doc, onPage?: Progress): HiddenItem[] {
  const ctx = context(doc);
  const swept = sweep(ctx);
  const found: HiddenItem[] = [];
  const metadata = findMetadata(ctx, swept);
  if (metadata.count) found.push(item("metadata", metadata.count, metadata.examples));
  const attachments = findAttachments(ctx, swept);
  if (attachments.count) found.push(item("attachments", attachments.count, attachments.examples, attachments.pages));
  const bookmarks = findBookmarks(ctx);
  if (bookmarks.count) found.push(item("bookmarks", bookmarks.count, bookmarks.examples));
  const comments = findComments(ctx);
  if (comments.count) found.push(item("comments", comments.count, comments.examples, comments.pages));
  const fields = findFormFields(ctx);
  if (fields.count) found.push(item("formFields", fields.count, fields.examples, fields.pages));
  const S = readPages(ctx, onPage);
  const text = findHiddenText(S);
  if (text.count) found.push(item("hiddenText", text.count, text.examples, text.pages));
  const layers = findHiddenLayers(S);
  if (layers.offered) found.push(item("hiddenLayers", layers.count, layers.examples, layers.pages));
  const scripts = findScripts(ctx, swept);
  if (scripts.count) found.push(item("scripts", scripts.count, scripts.examples, scripts.pages));
  const links = findLinks(ctx);
  if (links.count) found.push(item("links", links.count, links.examples, links.pages));
  const thumbnails = findThumbnails(ctx);
  if (thumbnails.count) found.push(item("thumbnails", thumbnails.count, thumbnails.examples, thumbnails.pages));
  const leftovers = findLeftovers(ctx, swept);
  if (leftovers.offered) found.push(item("leftovers", leftovers.count, leftovers.examples, leftovers.described.map((page) => ctx.pageOf.get(idOf(page)) ?? -1).filter((p) => p >= 0)));
  return found;
}

/**
 * Remove the kinds asked for, and say how many of each were removed (as
 * inspect counts them) and what had to stay. For leftovers the number is of
 * the private data removed: earlier versions of the file and unused objects
 * go only with the full rewrite that every removal needs.
 */
export function removeWithNotes(doc: Doc, kinds: HiddenKind[], onPage?: Progress): Removal {
  for (const kind of kinds) if (!KINDS.includes(kind)) throw new Error("Unknown type of hidden data: " + String(kind));
  const want = new Set(kinds);
  const ctx = context(doc);
  const counts: Partial<Record<HiddenKind, number>> = {};
  const notes: string[] = [];
  const swept = sweep(ctx);

  // Counted before anything goes, since one kind's removal takes some of another's with it.
  if (want.has("attachments")) counts.attachments = findAttachments(ctx, swept).count;
  if (want.has("comments")) counts.comments = findComments(ctx).count;
  if (want.has("scripts")) counts.scripts = findScripts(ctx, swept).count;
  if (want.has("links")) counts.links = findLinks(ctx).count;

  if (want.has("metadata")) counts.metadata = removeMetadata(ctx, swept);
  if (want.has("scripts")) removeScripts(ctx, swept);
  if (want.has("attachments")) removeAttachments(ctx, swept);
  if (want.has("bookmarks")) counts.bookmarks = removeBookmarks(ctx);
  if (want.has("comments")) removeComments(ctx);
  if (want.has("links")) removeLinks(ctx);
  // Before the fields are flattened: what they show then becomes page content, and is not what is looked for.
  if (want.has("hiddenText") || want.has("hiddenLayers")) {
    const S = readPages(ctx, onPage);
    const text = findHiddenText(S);
    const layers = findHiddenLayers(S);
    const withLayers = want.has("hiddenLayers") && layers.offered;
    rewrite(S, want.has("hiddenText"), withLayers);
    if (want.has("hiddenText")) {
      counts.hiddenText = text.count - text.left;
      if (text.left) notes.push("The program did not remove " + plural(text.left, "piece") + " of hidden text on lines with visible text, because that moves the visible text.");
    }
    if (want.has("hiddenLayers")) {
      counts.hiddenLayers = withLayers ? layers.count : 0;
      if (withLayers && S.undecided) notes.push("The program kept " + plural(S.undecided, "piece") + " of content that it cannot identify as hidden or visible. This content now always shows.");
      if (withLayers && S.shifted) notes.push("The program removed " + plural(S.shifted, "piece") + " of hidden-layer text from lines. The text that follows on these lines can be in a different position.");
    }
    if (S.unread.length) notes.push("The program cannot read the content of " + plural(S.unread.length, "page") + " and did not change it: page " + S.unread.slice(0, 10).map((p) => p + 1).join(", ") + (S.unread.length > 10 ? ", \u{2026}" : "") + ".");
  } else onPage?.(ctx.pages.length, ctx.pages.length);
  if (want.has("formFields")) counts.formFields = removeFormFields(ctx);
  if (want.has("thumbnails")) counts.thumbnails = removeThumbnails(ctx);
  if (want.has("leftovers")) counts.leftovers = removeLeftovers(ctx, sweep(ctx));

  const removed: Partial<Record<HiddenKind, number>> = {};
  for (const kind of KINDS) if (want.has(kind)) removed[kind] = counts[kind] ?? 0;
  return { removed, notes, needsFullRewrite: REMOVAL_LEAVES_TRACES };
}

/** Remove the kinds asked for; what was removed of each. See removeWithNotes and REMOVAL_LEAVES_TRACES. */
export function remove(doc: Doc, kinds: HiddenKind[], onPage?: Progress): Partial<Record<HiddenKind, number>> {
  return removeWithNotes(doc, kinds, onPage).removed;
}
