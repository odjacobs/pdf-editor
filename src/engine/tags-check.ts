/// The accessibility check, after the rules of Acrobat's "Accessibility
/// Check". What a program can decide is passed or failed; what only a person
/// can judge is left to one.
import type * as MuPDF from "mupdf";
import { may } from "./security";
import { readPage, survey } from "./tags-content";
import type { reader } from "./tags-read";
import { items, nameOf, numberOf, readTree, textOf, walk, type Element } from "./tags-tree";
import type { CheckFix, CheckItem, CheckReport, CheckResult, CheckStatus } from "./tags-types";
import type { SecurityInfo } from "./types";

type Lib = typeof MuPDF;
type Doc = MuPDF.PDFDocument;

/** Documents this long should have bookmarks. */
const BOOKMARKS_FROM = 21;
/** No more places than this are listed for one rule. */
const MOST_ITEMS = 100;

const children = (e: Element) => e.kids.flatMap((k) => (k.kind === "element" ? [k.element] : []));

export function accessibilityCheck(mupdf: Lib, doc: Doc, security: SecurityInfo, read: ReturnType<typeof reader>): CheckReport {
  const root = doc.getTrailer().get("Root");
  const count = doc.countPages();
  const tree = readTree(doc);
  const elements: Element[] = [];
  if (tree) walk(tree.root, (e) => e.id !== 0 && elements.push(e));
  const results: CheckResult[] = [];
  const add = (category: string, id: string, title: string, status: CheckStatus, detail: string, items: CheckItem[] = [], fix?: CheckFix) =>
    results.push({ id, category, title, status, detail, items: items.slice(0, MOST_ITEMS), ...(fix && status === "failed" && { fix }) });
  /** A rule that fails for each thing listed and passes when there is none. */
  const none = (category: string, id: string, title: string, found: CheckItem[], passed: string, failed: string, fix?: CheckFix) =>
    add(category, id, title, found.length ? "failed" : "passed", found.length ? failed : passed, found, fix);
  /** Rules about the tags say nothing of a document that has none. */
  const tagged = (category: string, id: string, title: string, run: () => void) => {
    if (tree) run();
    else add(category, id, title, "failed", "The document is not tagged", [], "autotag");
  };
  const at = (e: Element, text: string): CheckItem => ({ id: e.id, page: read.pagesOf(e)[0], text });
  const of = (type: string) => elements.filter((e) => e.standardType === type);

  // ---- The document ----------------------------------------------------------

  add("Document", "permission", "Screen readers can read the document", may(security, "accessibility") || may(security, "copy") ? "passed" : "failed",
    may(security, "accessibility") || may(security, "copy") ? "The protection lets assistive technology read the document" : "The protection does not let assistive technology read the document. Change the protection in the Protect menu.");

  // Each page's content, once, for the rules that look at it.
  const untagged: CheckItem[] = [];
  const unreadable: CheckItem[] = [];
  let anyText = false;
  let anyImage = false;
  /** The sequences the tree knows, as page:number. */
  const known = new Set<string>();
  for (const e of elements) {
    for (const kid of e.kids) if (kid.kind === "mcid" && !kid.stream) known.add(`${read.pageOf(kid.page)}:${kid.mcid}`);
  }
  for (let page = 0; page < count; page++) {
    const content = readPage(doc, page);
    survey(mupdf, doc, page, content);
    let loose = 0;
    for (const op of content.ops) {
      if (op.type === "text" && op.text.trim()) anyText = true;
      if (op.type === "image" || op.type === "form") anyImage = true;
      if (!op.artifact && !op.taggedForm && (op.mcid === null || !known.has(`${page}:${op.mcid}`))) loose++;
    }
    if (loose) untagged.push({ page, text: `Page ${page + 1}: ${loose === 1 ? "1 part" : `${loose} parts`} of the content outside the tags` });
    if (content.ops.some((op) => op.type === "text" && op.text.includes("\ufffd"))) unreadable.push({ page, text: `Page ${page + 1}: text with unknown characters` });
  }

  const scanned = !anyText && anyImage;
  add("Document", "image-only", "Not an image-only document", scanned ? "failed" : "passed",
    scanned ? "The pages are images with no text. First find the text in them (File > Recognize text)." : "The document has text, or it has no images");
  const marked = root.get("MarkInfo", "Marked");
  const isMarked = marked.isBoolean() && marked.asBoolean();
  add("Document", "tagged", "Document is tagged", tree && isMarked ? "passed" : "failed",
    !tree ? "The document has no tags" : isMarked ? "The document has tags and is marked as tagged" : "The document has tags, but it is not marked as tagged", [], tree ? "marked" : "autotag");
  add("Document", "reading-order", "Logical reading order", "manual", "Examine the Reading order view and the Tags panel");
  const lang = textOf(root.get("Lang"));
  add("Document", "language", "Language is set", lang ? "passed" : "failed", lang ? `The language is ${lang}` : "The document has no language", [], "language");
  const title = (doc.getMetaData("info:Title") ?? "").trim();
  const shown = root.get("ViewerPreferences", "DisplayDocTitle");
  const isShown = shown.isBoolean() && shown.asBoolean();
  add("Document", "title", "Title is set and shown", title && isShown ? "passed" : "failed",
    !title ? "The document has no title" : isShown ? `The title is “${title}”` : "The title bar shows the file name, not the title", [], "title");
  const bookmarks = root.get("Outlines", "First").isDictionary();
  add("Document", "bookmarks", "Bookmarks in a long document", count < BOOKMARKS_FROM || bookmarks ? "passed" : "failed",
    count < BOOKMARKS_FROM ? `Bookmarks are necessary only for documents of ${BOOKMARKS_FROM} pages or more` : bookmarks ? "The document has bookmarks" : `The document has ${count} pages and no bookmarks`);
  add("Document", "contrast", "Color contrast", "manual", "Make sure that the text has a clear contrast with the background");

  // ---- Page content ----------------------------------------------------------

  tagged("Page content", "content", "All page content is tagged", () =>
    none("Page content", "content", "All page content is tagged", untagged, "All content is tagged or marked as an artifact", "Some content has no tag and is not an artifact"));

  const objects = new Set<number>();
  for (const e of elements) for (const kid of e.kids) if (kid.kind === "object" && kid.object.isIndirect()) objects.add(kid.object.asIndirect());
  const loose: CheckItem[] = [];
  const looseFields: CheckItem[] = [];
  const undescribed: CheckItem[] = [];
  const unordered: CheckItem[] = [];
  for (let page = 0; page < count; page++) {
    const dictionary = doc.findPage(page);
    const annotations = items(dictionary.get("Annots")).filter((a) => a.isDictionary() && nameOf(a.get("Subtype")) !== "Popup");
    if (annotations.length && nameOf(dictionary.get("Tabs")) !== "S") unordered.push({ page, text: `Page ${page + 1}` });
    for (const annotation of annotations) {
      const subtype = nameOf(annotation.get("Subtype"));
      if (numberOf(annotation.get("F")) & 2 || subtype === "PrinterMark") continue;
      const field = subtype === "Widget";
      if (!annotation.isIndirect() || !objects.has(annotation.asIndirect())) {
        (field ? looseFields : loose).push({ page, text: `Page ${page + 1}: ${field ? "a form field" : subtype === "Link" ? "a link" : `a ${subtype} comment`}` });
      }
      if (field) {
        const description = textOf(annotation.getInheritable("TU")).trim();
        if (!description) undescribed.push({ page, text: `Page ${page + 1}: field “${textOf(annotation.getInheritable("T")) || "unnamed"}”` });
      }
    }
  }
  tagged("Page content", "annotations", "All comments and links are tagged", () =>
    none("Page content", "annotations", "All comments and links are tagged", loose, "All links and comments are in the tags", "Some links or comments are not in the tags"));
  none("Page content", "tab-order", "Tab order follows the structure", unordered, "On pages with comments or links, the tab order agrees with the tags", "Some pages do not use the tag order as the tab order", "tabs");
  none("Page content", "encoding", "Characters can be read", unreadable, "The program can identify every character", "Some fonts do not identify their characters");

  // ---- Forms -----------------------------------------------------------------

  tagged("Forms", "fields-tagged", "Form fields are tagged", () =>
    none("Forms", "fields-tagged", "Form fields are tagged", looseFields, "All form fields are in the tags", "Some form fields are not in the tags"));
  none("Forms", "field-descriptions", "Form fields have descriptions", undescribed, "Every form field has a description", "Some form fields have no description (tooltip). Add a description in the field properties.");

  // ---- Alternate text --------------------------------------------------------

  const has = (e: Element, key: string) => textOf(e.object.get(key)).trim() !== "";
  const alt = (e: Element) => has(e, "Alt") || has(e, "ActualText");
  const under = (e: Element, test: (x: Element) => boolean): boolean => children(e).some((c) => test(c) || under(c, test));
  const holdsContent = (e: Element): boolean => e.kids.some((k) => k.kind !== "element") || children(e).some(holdsContent);
  const holdsObject = (e: Element): boolean => e.kids.some((k) => k.kind === "object") || children(e).some(holdsObject);
  tagged("Alternate text", "figures", "Figures have alternate text", () =>
    none("Alternate text", "figures", "Figures have alternate text", elements.filter((e) => (e.standardType === "Figure" || e.standardType === "Formula") && !alt(e)).map((e) => at(e, e.standardType)),
      "Every figure has alternate text", "Some figures have no alternate text", "alt"));
  tagged("Alternate text", "nested-alt", "Alternate text is not nested", () =>
    none("Alternate text", "nested-alt", "Alternate text is not nested", elements.filter((e) => alt(e) && under(e, alt)).map((e) => at(e, `${e.type} has alternate text that hides other alternate text`)),
      "No alternate text hides other alternate text", "Screen readers do not read some alternate text"));
  tagged("Alternate text", "alt-content", "Alternate text belongs to content", () =>
    none("Alternate text", "alt-content", "Alternate text belongs to content", elements.filter((e) => alt(e) && !holdsContent(e)).map((e) => at(e, `${e.type} has no content`)),
      "All alternate text has content", "Some alternate text has no content"));
  tagged("Alternate text", "alt-hides", "Alternate text does not hide comments or links", () =>
    none("Alternate text", "alt-hides", "Alternate text does not hide comments or links",
      elements.filter((e) => alt(e) && !["Link", "Form", "Annot"].includes(e.standardType) && holdsObject(e)).map((e) => at(e, `${e.type} has alternate text and contains a comment, link or field`)),
      "No alternate text hides a link, comment or field", "Some alternate text hides a link, comment or field"));

  // ---- Tables ----------------------------------------------------------------

  const rowsOf = (table: Element) => children(table).flatMap((c) => (["THead", "TBody", "TFoot"].includes(c.standardType) ? children(c) : c.standardType === "Caption" ? [] : [c]));
  const tables = of("Table");
  const badRows: CheckItem[] = [
    ...tables.filter((t) => rowsOf(t).some((r) => r.standardType !== "TR")).map((t) => at(t, "A table contains elements other than rows")),
    ...of("TR").filter((r) => !r.parent || !["Table", "THead", "TBody", "TFoot"].includes(r.parent.standardType)).map((r) => at(r, "A row is not in a table")),
  ];
  const badCells: CheckItem[] = [
    ...of("TR").filter((r) => children(r).some((c) => c.standardType !== "TH" && c.standardType !== "TD")).map((r) => at(r, "A row contains elements other than cells")),
    ...[...of("TH"), ...of("TD")].filter((c) => c.parent?.standardType !== "TR").map((c) => at(c, "A cell is not in a row")),
  ];
  const span = (cell: Element, key: string) => {
    for (const a of items(cell.object.get("A"))) if (a.isDictionary() && a.get(key).isNumber()) return Math.max(1, Math.min(1000, a.get(key).asNumber()));
    return 1;
  };
  const irregular = tables.filter((table) => {
    const widths: number[] = [];
    rowsOf(table).forEach((row, r) => {
      for (const cell of children(row)) {
        for (let k = 0; k < Math.min(span(cell, "RowSpan"), 1000); k++) widths[r + k] = (widths[r + k] ?? 0) + span(cell, "ColSpan");
      }
    });
    return new Set(Array.from(widths, (w) => w ?? 0)).size > 1;
  });
  tagged("Tables", "rows", "Rows are in tables", () => none("Tables", "rows", "Rows are in tables", badRows, "Every row is part of a table", "Some tables or rows have an incorrect structure"));
  tagged("Tables", "cells", "Cells are in rows", () => none("Tables", "cells", "Cells are in rows", badCells, "Every cell is part of a row", "Some rows or cells have an incorrect structure"));
  tagged("Tables", "headers", "Tables have header cells", () =>
    none("Tables", "headers", "Tables have header cells", tables.filter((t) => !under(t, (c) => c.standardType === "TH")).map((t) => at(t, "A table with no header cell")),
      "Every table has header cells", "Some tables have no header cells"));
  tagged("Tables", "regular", "Tables are regular", () =>
    none("Tables", "regular", "Tables are regular", irregular.map((t) => at(t, "The rows of this table have different numbers of columns")),
      "Every row of every table has the same number of columns", "Some tables have rows with different numbers of columns"));

  // ---- Lists and headings ----------------------------------------------------

  tagged("Lists", "list-items", "List items are in lists", () =>
    none("Lists", "list-items", "List items are in lists", [
      ...of("LI").filter((i) => i.parent?.standardType !== "L").map((i) => at(i, "A list item is not in a list")),
      ...of("L").filter((l) => children(l).some((c) => !["LI", "L", "Caption"].includes(c.standardType))).map((l) => at(l, "A list contains elements other than list items")),
    ], "Lists contain list items", "Some lists do not have a correct list item structure"));
  tagged("Lists", "list-parts", "List items contain labels and bodies", () =>
    none("Lists", "list-parts", "List items contain labels and bodies", [
      ...[...of("Lbl"), ...of("LBody")].filter((p) => p.standardType === "LBody" && p.parent?.standardType !== "LI").map((p) => at(p, "A list body is not in a list item")),
      ...of("LI").filter((i) => children(i).some((c) => c.standardType !== "Lbl" && c.standardType !== "LBody") || i.kids.some((k) => k.kind !== "element")).map((i) => at(i, "A list item contains elements other than a label and a body")),
    ], "List items contain only labels and bodies", "Some list items do not contain only labels and bodies"));
  tagged("Headings", "headings", "Headings have the correct levels", () => {
    let last = 0;
    const skipped: CheckItem[] = [];
    for (const e of elements) {
      const level = Number(/^H([1-6])$/.exec(e.standardType)?.[1] ?? 0);
      if (!level) continue;
      if (level > last + 1) skipped.push(at(e, last ? `${e.standardType} follows H${last}` : `The first heading is ${e.standardType}`));
      last = level;
    }
    none("Headings", "headings", "Headings have the correct levels", skipped, "No heading level is missing", "Some heading levels are missing");
  });

  const tally = (status: CheckStatus) => results.filter((r) => r.status === status).length;
  return { results, passed: tally("passed"), failed: tally("failed"), manual: tally("manual") };
}
