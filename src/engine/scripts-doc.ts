/// Where a document keeps its scripts, and changing them. Nothing here runs
/// anything.
///
/// A script is a JavaScript action: a dictionary with /S /JavaScript and the
/// text in /JS, a string or a stream. Actions hang from the document's name
/// tree (document-level scripts), its open action and /AA, a page's /AA, a
/// field's and a widget's /AA and /A, and the /A of bookmarks and links. An
/// action can be followed by others (/Next): each JavaScript one among them is
/// listed, edited and removed on its own, and the others are left as they are.
import type * as MuPDF from "mupdf";
import type { DocumentTrigger, FieldTrigger, ScriptEntry, ScriptPlaces, ScriptTarget, WidgetTrigger } from "./scripts-types";
import { formFields } from "./xfdf";

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;

const MAX_ACTIONS = 64;
const MAX_DEPTH = 64;
const MAX_BOOKMARKS = 20_000;
/** Scripts longer than this are stored as streams. */
const LONG = 4000;

const str = (o: Obj): string | undefined => (o.isString() ? o.asString() : o.isName() ? o.asName() : undefined);
const items = (o: Obj): Obj[] => (o.isArray() ? Array.from({ length: o.length }, (_, i) => o.get(i)) : []);
const numberOf = (o: Obj) => (o.isIndirect() ? o.asIndirect() : 0);
const isJavaScript = (o: Obj) => o.isDictionary() && str(o.get("S")) === "JavaScript";

/** PDFDocEncoding where it differs from Latin-1. */
const DOC_ENCODING: Record<number, string> = {};
"˘ˇˆ˙˝˛˚˜".split("").forEach((c, i) => (DOC_ENCODING[0x18 + i] = c));
"•†‡…—–ƒ⁄‹›−‰„“”‘’‚™ﬁﬂŁŒŠŸŽıłœšž".split("").forEach((c, i) => (DOC_ENCODING[0x80 + i] = c));
DOC_ENCODING[0xa0] = "€";

/** The text of a stream: UTF-16 or UTF-8 when it says so at its start, otherwise PDFDocEncoding. */
export function decodeScript(bytes: Uint8Array): string {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder().decode(bytes.subarray(3));
  let out = "";
  for (const b of bytes) out += DOC_ENCODING[b] ?? String.fromCharCode(b);
  return out;
}

/** The text of a /JS entry. */
function textOf(js: Obj): string | undefined {
  if (js.isStream()) {
    const buffer = js.readStream();
    const bytes = buffer.asUint8Array().slice();
    buffer.destroy();
    return decodeScript(bytes);
  }
  return js.isString() ? js.asString() : undefined;
}

/** A /JS entry holding `text`. */
function textObject(d: Doc, text: string): Obj {
  if (text.length <= LONG) return d.newString(text);
  if (/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text)) return d.addStream(text, d.newDictionary());
  const bytes = new Uint8Array(2 + text.length * 2);
  bytes.set([0xfe, 0xff]);
  for (let i = 0; i < text.length; i++) bytes.set([text.charCodeAt(i) >> 8, text.charCodeAt(i) & 255], 2 + i * 2);
  return d.addStream(bytes, d.newDictionary());
}

function newAction(d: Doc, script: string): Obj {
  const action = d.newDictionary();
  action.put("S", d.newName("JavaScript"));
  action.put("JS", textObject(d, script));
  return action;
}

// ---------------------------------------------------------------------------
// Chains of actions
// ---------------------------------------------------------------------------

const nextOf = (action: Obj): Obj[] => {
  const next = action.get("Next");
  return next.isArray() ? items(next) : next.isDictionary() ? [next] : [];
};

/** The JavaScript actions of a chain, in the order they would be carried out. */
function javascriptActions(root: Obj): Obj[] {
  const out: Obj[] = [];
  const seen = new Set<number>();
  let left = MAX_ACTIONS;
  const walk = (action: Obj) => {
    const number = numberOf(action);
    if (!action.isDictionary() || left-- <= 0 || (number && seen.has(number))) return;
    seen.add(number);
    if (isJavaScript(action)) out.push(action);
    nextOf(action).forEach(walk);
  };
  walk(root);
  return out;
}

/** The scripts of a chain of actions. */
export function chainScripts(root: Obj): string[] {
  return javascriptActions(root).map((a) => textOf(a.get("JS")) ?? "");
}

/** The chain without the JavaScript actions `drop` says (by their place among them): the actions that stand where `root` did. */
function without(d: Doc, root: Obj, drop: (part: number) => boolean): Obj[] {
  let part = 0;
  const seen = new Set<number>();
  const walk = (action: Obj, depth: number): Obj[] => {
    const number = numberOf(action);
    if (!action.isDictionary() || depth > MAX_ACTIONS || (number && seen.has(number))) return [];
    seen.add(number);
    const mine = isJavaScript(action) ? part++ : -1;
    const kept = nextOf(action).flatMap((next) => walk(next, depth + 1));
    if (mine >= 0 && drop(mine)) return kept;
    if (kept.length === 0) action.delete("Next");
    else action.put("Next", kept.length === 1 ? kept[0] : arrayOf(d, kept));
    return [action];
  };
  return walk(root, 0);
}

function arrayOf(d: Doc, values: Obj[]): Obj {
  const out = d.newArray();
  for (const v of values) out.push(v);
  return out;
}

/** A place that holds one action. */
interface Slot {
  get(): Obj;
  set(value: Obj | null): void;
}

const entry = (dict: Obj, key: string): Slot => ({
  get: () => dict.get(key),
  set: (value) => (value ? dict.put(key, value) : dict.delete(key)),
});

/** An entry of a dictionary's /AA, which is made when needed and removed when empty. */
const additional = (d: Doc, dict: Obj, key: string): Slot => ({
  get: () => dict.get("AA", key),
  set(value) {
    if (value) {
      if (!dict.get("AA").isDictionary()) dict.put("AA", d.newDictionary());
      dict.get("AA").put(key, value);
    } else if (dict.get("AA").isDictionary()) {
      dict.get("AA").delete(key);
      let left = 0;
      dict.get("AA").forEach(() => left++);
      if (!left) dict.delete("AA");
    }
  },
});

/** Take the JavaScript actions `drop` says out of a slot's chain. */
function strip(d: Doc, slot: Slot, drop: (part: number) => boolean): void {
  const root = slot.get();
  if (!javascriptActions(root).length) return;
  const [first, ...rest] = without(d, root, drop);
  if (!first) return slot.set(null);
  if (rest.length) first.put("Next", arrayOf(d, [...nextOf(first), ...rest]));
  slot.set(first);
}

// ---------------------------------------------------------------------------
// The places
// ---------------------------------------------------------------------------

const FIELD_TRIGGERS: [FieldTrigger, string][] = [["K", "Keystroke"], ["F", "Format"], ["V", "Validate"], ["C", "Calculate"]];
const WIDGET_TRIGGERS: [WidgetTrigger, string][] = [
  ["A", "Click"], ["U", "Mouse up"], ["D", "Mouse down"], ["E", "Mouse enter"], ["X", "Mouse exit"], ["Fo", "Focus"], ["Bl", "Blur"],
  ["PO", "Page opened"], ["PC", "Page closed"], ["PV", "Page shown"], ["PI", "Page hidden"],
];
const DOCUMENT_TRIGGERS: [DocumentTrigger, string][] = [["WC", "Before close"], ["WS", "Before save"], ["DS", "After save"], ["WP", "Before print"], ["DP", "After print"]];
const PAGE_TRIGGERS: ["O" | "C", string][] = [["O", "Page opened"], ["C", "Page closed"]];

const actionSlot = (d: Doc, dict: Obj, trigger: WidgetTrigger): Slot => (trigger === "A" ? entry(dict, "A") : additional(d, dict, trigger));

const root = (d: Doc) => d.getTrailer().get("Root");

/** The entries of the JavaScript name tree. */
export function documentScripts(d: Doc): { name: string; action: Obj }[] {
  const out: { name: string; action: Obj }[] = [];
  const seen = new Set<number>();
  const walk = (node: Obj, depth: number) => {
    const number = numberOf(node);
    if (!node.isDictionary() || depth > MAX_DEPTH || (number && seen.has(number))) return;
    seen.add(number);
    const names = node.get("Names");
    for (let i = 0; names.isArray() && i + 1 < names.length; i += 2) out.push({ name: str(names.get(i)) ?? "", action: names.get(i + 1) });
    for (const kid of items(node.get("Kids"))) walk(kid, depth + 1);
  };
  walk(root(d).get("Names", "JavaScript"), 0);
  return out;
}

/** Write the name tree afresh, as one node, in name order; no tree at all when there is nothing in it. */
function writeDocumentScripts(d: Doc, entries: { name: string; action: Obj }[]): void {
  const catalog = root(d);
  if (!entries.length) {
    if (!catalog.get("Names").isDictionary()) return;
    catalog.get("Names").delete("JavaScript");
    let left = 0;
    catalog.get("Names").forEach(() => left++);
    if (!left) catalog.delete("Names");
    return;
  }
  const names = d.newArray();
  for (const { name, action } of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    names.push(d.newString(name));
    names.push(action);
  }
  const node = d.newDictionary();
  node.put("Names", names);
  if (!catalog.get("Names").isDictionary()) catalog.put("Names", d.newDictionary());
  catalog.get("Names").put("JavaScript", d.addObject(node));
}

interface Bookmark {
  path: number[];
  title: string;
  item: Obj;
}

function bookmarks(d: Doc): Bookmark[] {
  const out: Bookmark[] = [];
  const seen = new Set<number>();
  const walk = (item: Obj, above: number[]) => {
    for (let at = 0; above.length < MAX_DEPTH && out.length < MAX_BOOKMARKS && item.isDictionary(); at++) {
      const number = numberOf(item);
      if (number) {
        if (seen.has(number)) return;
        seen.add(number);
      }
      const path = [...above, at];
      out.push({ path, title: (str(item.get("Title")) ?? "").replace(/\p{Cc}+/gu, " ").trim(), item });
      walk(item.get("First"), path);
      item = item.get("Next");
    }
  };
  walk(root(d).get("Outlines", "First"), []);
  return out;
}

/** An annotation's name among its page's: its object number, or less than 0 by its place. */
const annotId = (annot: Obj, at: number) => numberOf(annot) || -(at + 1);

/** Every slot of the document that can hold a script, with what to call it. */
function places(d: Doc): { slot: Slot; target: (part: number) => ScriptTarget; group: ScriptEntry["group"]; where: string; name: string }[] {
  const out: ReturnType<typeof places> = [];
  const add = (slot: Slot, target: (part: number) => ScriptTarget, group: ScriptEntry["group"], where: string, name: string) => {
    if (slot.get().isDictionary()) out.push({ slot, target, group, where, name });
  };
  const catalog = root(d);
  add(entry(catalog, "OpenAction"), (part) => ({ kind: "open", part }), "actions", "Document", "When opened");
  for (const [trigger, name] of DOCUMENT_TRIGGERS) add(additional(d, catalog, trigger), (part) => ({ kind: "docAction", trigger, part }), "actions", "Document", name);

  const pages = d.countPages();
  const pageOfAnnot = new Map<number, number>();
  const others: { page: number; annot: Obj; at: number; subtype: string }[] = [];
  for (let page = 0; page < pages; page++) {
    const object = d.findPage(page);
    for (const [trigger, name] of PAGE_TRIGGERS) add(additional(d, object, trigger), (part) => ({ kind: "pageAction", page, trigger, part }), "pages", `Page ${page + 1}`, name);
    items(object.get("Annots")).forEach((annot, at) => {
      if (!annot.isDictionary()) return;
      if (numberOf(annot)) pageOfAnnot.set(numberOf(annot), page);
      const subtype = str(annot.get("Subtype")) ?? "";
      if (subtype !== "Widget" && (annot.get("A").isDictionary() || annot.get("AA").isDictionary())) others.push({ page, annot, at, subtype });
    });
  }

  for (const field of formFields(d)) {
    const where = `Field ${field.name}`;
    for (const [trigger, name] of FIELD_TRIGGERS) add(additional(d, field.node, trigger), (part) => ({ kind: "field", name: field.name, trigger, part }), "fields", where, name);
    field.widgets.forEach((widget, n) => {
      const id = numberOf(widget);
      const page = pageOfAnnot.get(id);
      if (page === undefined) return;
      const which = field.widgets.length > 1 ? `${where} (${n + 1} of ${field.widgets.length})` : where;
      for (const [trigger, name] of WIDGET_TRIGGERS) add(actionSlot(d, widget, trigger), (part) => ({ kind: "widget", page, id, trigger, part }), "fields", which, name);
    });
  }

  for (const { path, title, item } of bookmarks(d)) add(entry(item, "A"), (part) => ({ kind: "bookmark", path, part }), "bookmarks", `Bookmark ${title}`, "Click");

  for (const { page, annot, at, subtype } of others) {
    const id = annotId(annot, at);
    const where = `${subtype === "Link" ? "Link" : "Comment"} on page ${page + 1}`;
    for (const [trigger, name] of WIDGET_TRIGGERS) add(actionSlot(d, annot, trigger), (part) => ({ kind: "annot", page, id, trigger, part }), "links", where, name);
  }
  return out;
}

/** Every script the document holds. */
export function inventory(d: Doc): ScriptEntry[] {
  const out: ScriptEntry[] = [];
  for (const { name, action } of documentScripts(d)) {
    const script = chainScripts(action).join("\n");
    if (javascriptActions(action).length) out.push({ target: { kind: "document", name }, group: "document", where: "Document", name, script });
  }
  for (const place of places(d)) {
    chainScripts(place.slot.get()).forEach((script, part) => out.push({ target: place.target(part), group: place.group, where: place.where, name: place.name, script }));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Changing them
// ---------------------------------------------------------------------------

const GONE = "The document does not contain this script location now.";

function need<T>(value: T | undefined | null | false, message = GONE): T {
  if (!value) throw new Error(message);
  return value as T;
}

function pageObject(d: Doc, page: number): Obj {
  need(Number.isInteger(page) && page >= 0 && page < d.countPages(), "There is no such page.");
  return d.findPage(page);
}

/** The slot a target names, other than a document-level script. */
function slotOf(d: Doc, target: Exclude<ScriptTarget, { kind: "document" }>): Slot {
  switch (target.kind) {
    case "open":
      return entry(root(d), "OpenAction");
    case "docAction":
      need(DOCUMENT_TRIGGERS.some(([t]) => t === target.trigger), "There is no such document event.");
      return additional(d, root(d), target.trigger);
    case "pageAction":
      need(PAGE_TRIGGERS.some(([t]) => t === target.trigger), "There is no such page event.");
      return additional(d, pageObject(d, target.page), target.trigger);
    case "field": {
      need(FIELD_TRIGGERS.some(([t]) => t === target.trigger), "There is no such field event.");
      return additional(d, need(formFields(d).find((f) => f.name === target.name)).node, target.trigger);
    }
    case "widget":
    case "annot": {
      need(WIDGET_TRIGGERS.some(([t]) => t === target.trigger), "There is no such event.");
      const annot = items(pageObject(d, target.page).get("Annots")).find((a, at) => annotId(a, at) === target.id);
      return actionSlot(d, need(annot), target.trigger);
    }
    case "bookmark": {
      const wanted = target.path.join(".");
      return entry(need(bookmarks(d).find((b) => b.path.join(".") === wanted)).item, "A");
    }
  }
}

/** The chain at a target, for running it; empty for a place with no script. */
export function scriptsAt(d: Doc, target: Exclude<ScriptTarget, { kind: "document" }>): string[] {
  return chainScripts(slotOf(d, target).get());
}

/** Keep the calculation order (/AcroForm /CO) in step with a field's having a calculate script. */
function keepCalculationOrder(d: Doc, node: Obj): void {
  const form = root(d).get("AcroForm");
  const number = numberOf(node);
  if (!form.isDictionary() || !number) return;
  const co = form.get("CO");
  const at = items(co).findIndex((o) => numberOf(o) === number);
  if (!javascriptActions(node.get("AA", "C")).length) {
    if (at >= 0) co.delete(at);
    if (co.isArray() && co.length === 0) form.delete("CO");
  } else if (at < 0) {
    if (!co.isArray()) form.put("CO", d.newArray());
    form.get("CO").push(node);
  }
}

/** A widget's full field name; empty for an annotation that is no field's. */
export function fieldName(widget: Obj): string {
  const parts: string[] = [];
  for (let node = widget, depth = 0; node.isDictionary() && depth < MAX_DEPTH; node = node.get("Parent"), depth++) {
    const part = str(node.get("T"));
    if (part !== undefined) parts.unshift(part);
  }
  return parts.join(".");
}

/** Where a script can be put: the document's fields, their widgets, its bookmarks and links. */
export function scriptPlaces(d: Doc): ScriptPlaces {
  const out: ScriptPlaces = { pages: d.countPages(), fields: [], widgets: [], bookmarks: [], links: [] };
  out.fields = [...new Set(formFields(d).map((f) => f.name))];
  for (let page = 0; page < out.pages; page++) {
    let links = 0;
    items(d.findPage(page).get("Annots")).forEach((annot, at) => {
      if (!annot.isDictionary()) return;
      const subtype = str(annot.get("Subtype"));
      const id = annotId(annot, at);
      if (subtype === "Widget") out.widgets.push({ page, id, label: `${fieldName(annot)} (page ${page + 1})` });
      else if (subtype === "Link") out.links.push({ page, id, label: `Link ${++links} on page ${page + 1}` });
    });
  }
  out.bookmarks = bookmarks(d).map(({ path, title }) => ({ path, label: title || "Untitled bookmark" }));
  return out;
}

/**
 * A bookmark or link that goes somewhere takes a script after going there,
 * so that it still goes there for readers that run nothing. False when it
 * does something else when clicked.
 */
function addAfterGoing(d: Doc, dict: Obj, script: string): boolean {
  const action = dict.get("A");
  const destination = dict.get("Dest");
  if (action.isDictionary()) {
    if (str(action.get("S")) !== "GoTo") return false;
    action.put("Next", arrayOf(d, [...nextOf(action), newAction(d, script)]));
  } else if (!destination.isNull()) {
    const go = d.newDictionary();
    go.put("S", d.newName("GoTo"));
    go.put("D", destination);
    go.put("Next", newAction(d, script));
    dict.delete("Dest");
    dict.put("A", go);
  } else dict.put("A", newAction(d, script));
  return true;
}

/** The bookmark or annotation a target names. */
function holderOf(d: Doc, target: Extract<ScriptTarget, { kind: "bookmark" | "annot" }>): Obj {
  if (target.kind === "bookmark") {
    const wanted = target.path.join(".");
    return need(bookmarks(d).find((b) => b.path.join(".") === wanted)).item;
  }
  return need(items(pageObject(d, target.page).get("Annots")).find((a, at) => annotId(a, at) === target.id));
}

/** Change the script at a place, add one there, or with null remove it. */
export function setScript(d: Doc, target: ScriptTarget, script: string | null): void {
  if (target.kind === "document") {
    const entries = documentScripts(d);
    const at = entries.findIndex((e) => e.name === target.name);
    if (script === null) {
      need(at >= 0);
      entries.splice(at, 1);
    } else if (at >= 0) entries[at] = { name: target.name, action: d.addObject(newAction(d, script)) };
    else {
      need(target.name, "A name is necessary for the script.");
      entries.push({ name: target.name, action: d.addObject(newAction(d, script)) });
    }
    writeDocumentScripts(d, entries);
    return;
  }

  const slot = slotOf(d, target);
  const part = target.part ?? 0;
  const existing = javascriptActions(slot.get())[part];
  if (script === null) {
    need(existing);
    strip(d, slot, (n) => n === part);
  } else if (existing) {
    existing.put("JS", textObject(d, script));
  } else {
    need(part === 0);
    if (target.kind === "bookmark" || (target.kind === "annot" && target.trigger === "A")) {
      need(addAfterGoing(d, holderOf(d, target), script), "A click on this object already does a different action.");
      return;
    }
    const action = newAction(d, script);
    let before = slot.get();
    // The open action may be a place to go to rather than an action: it becomes one that follows.
    if (target.kind === "open" && before.isArray()) {
      const go = d.newDictionary();
      go.put("S", d.newName("GoTo"));
      go.put("D", before);
      before = go;
    }
    if (before.isDictionary()) action.put("Next", before);
    slot.set(action);
  }
  if (target.kind === "field" && target.trigger === "C") keepCalculationOrder(d, need(formFields(d).find((f) => f.name === target.name)).node);
}

export function addDocumentScript(d: Doc, name: string, script: string): void {
  need(name.trim(), "A name is necessary for the script.");
  need(!documentScripts(d).some((e) => e.name === name.trim()), "There is already a script with that name.");
  setScript(d, { kind: "document", name: name.trim() }, script);
}

export function renameDocumentScript(d: Doc, name: string, newName: string): void {
  const to = newName.trim();
  need(to, "A name is necessary for the script.");
  const entries = documentScripts(d);
  const found = need(entries.find((e) => e.name === name));
  need(to === name || !entries.some((e) => e.name === to), "There is already a script with that name.");
  found.name = to;
  writeDocumentScripts(d, entries);
}

/** Take every script out of the document. Returns how many there were. */
export function removeAllScripts(d: Doc): number {
  const count = inventory(d).length;
  writeDocumentScripts(d, []);
  for (const place of places(d)) strip(d, place.slot, () => true);
  // Widgets that belong to no field are not among the places; their scripts go too.
  for (let page = 0; page < d.countPages(); page++) {
    for (const annot of items(d.findPage(page).get("Annots"))) {
      if (annot.isDictionary()) for (const [trigger] of WIDGET_TRIGGERS) strip(d, actionSlot(d, annot, trigger), () => true);
    }
  }
  for (const field of formFields(d)) keepCalculationOrder(d, field.node);
  return count;
}
