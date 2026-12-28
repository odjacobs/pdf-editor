/// How the annotations on a page belong together: replies to a comment, and
/// marks that act as one. Works on the PDF's own objects, so that a page with
/// no comments costs no more than a look at its list of annotations.
import type * as MuPDF from "mupdf";
import { parsePdfDate } from "./navigation";

/** One entry in a page's list of annotations. */
export interface Entry {
  /** The annotation's object number. */
  id: number;
  object: MuPDF.PDFObject;
  subtype: string;
  /** The annotation on the same page that this one replies to or is grouped with. */
  parent: number | null;
  /** Grouped with its parent, to be treated as one with it, rather than a reply to it. */
  grouped: boolean;
}

/** Parts of the page's workings that a reader would not call comments. */
const NOT_COMMENTS = new Set(["Widget", "Link", "Popup", "Screen", "Movie", "RichMedia"]);

/** The annotations a page lists, apart from form fields, links and pop-ups. */
export function readEntries(page: MuPDF.PDFObject): Entry[] {
  const list = page.get("Annots");
  if (!list.isArray()) return [];
  const entries: Entry[] = [];
  for (let i = 0; i < list.length; i++) {
    const object = list.get(i);
    if (!object.isDictionary()) continue;
    const subtype = object.get("Subtype").asName();
    if (NOT_COMMENTS.has(subtype)) continue;
    const target = object.get("IRT");
    entries.push({
      id: object.asIndirect(),
      object,
      subtype,
      parent: target.isIndirect() ? target.asIndirect() : null,
      grouped: object.get("RT").asName() === "Group",
    });
  }
  // A reply whose comment is gone stands on its own.
  const ids = new Set(entries.map((e) => e.id));
  for (const entry of entries) {
    if (entry.parent !== null && (!ids.has(entry.parent) || entry.parent === entry.id)) entry.parent = null;
  }
  return entries;
}

/**
 * For each reply, the annotation that its thread of replies hangs from.
 * Replies that only answer each other in a circle are left out, and so count
 * as comments themselves.
 */
export function replyRoots(entries: Entry[]): Map<number, number> {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const isReply = (e: Entry) => e.subtype === "Text" && e.parent !== null && !e.grouped;
  const roots = new Map<number, number>();
  for (const entry of entries) {
    if (!isReply(entry)) continue;
    const seen = new Set<number>();
    let at = entry;
    while (isReply(at) && !seen.has(at.id)) {
      seen.add(at.id);
      at = byId.get(at.parent!)!;
    }
    if (!isReply(at)) roots.set(entry.id, at.id);
  }
  return roots;
}

/** Everything that goes when annotation `id` is deleted: itself, what it is grouped with, and all replies to any of them. */
export function deletedWith(entries: Entry[], id: number): Set<number> {
  const gone = new Set([id]);
  for (let before = 0; before !== gone.size; ) {
    before = gone.size;
    for (const entry of entries) {
      if (entry.parent === null) continue;
      if (gone.has(entry.parent)) gone.add(entry.id);
      else if (entry.grouped && gone.has(entry.id)) gone.add(entry.parent);
    }
  }
  return gone;
}

/** A text entry of an annotation; empty when it has none. */
export function textEntry(object: MuPDF.PDFObject, key: string): string {
  const value = object.get(key);
  return value.isString() ? value.asString() : "";
}

/** A date entry of an annotation as ISO 8601; null when missing or unreadable. */
export function dateEntry(object: MuPDF.PDFObject, key: string): string | null {
  return parsePdfDate(textEntry(object, key));
}

/** Set a text entry of an annotation, or remove it when `text` is empty. */
export function putText(doc: MuPDF.PDFDocument, object: MuPDF.PDFObject, key: string, text: string) {
  if (text) object.put(key, doc.newString(text));
  else object.delete(key);
}

/** For sorting by when things were written: those that do not say come last. */
export function writtenAt(item: { created: string | null; modified: string | null }): number {
  const time = Date.parse(item.created ?? item.modified ?? "");
  return Number.isNaN(time) ? Number.MAX_VALUE : time;
}
