/// Tagging a document that has no tags. What is a heading, a paragraph, a
/// list or a table is judged from the page's layout (layout.ts); each drawing
/// operator is then put in the marked content of the element it belongs to, or
/// marked as an artifact, and the structure tree is built over them.
import type * as MuPDF from "mupdf";
import type { Paragraph } from "./convert-types";
import { bodySize, pageLayout } from "./layout";
import { boxAround, contentStreams, pageTransform, readPage, splicePage, survey, type PageContent, type PaintOp, type Splice } from "./tags-content";
import { items, nameOf, numberOf, structRoot, textOf } from "./tags-tree";
import type { Rect } from "./types";

type Lib = typeof MuPDF;
type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;

/** An element being built. */
export interface Made {
  type: string;
  kids: MadeKid[];
  /** Kept although nothing is in it: the empty cell of a table holds its place. */
  keep?: boolean;
  rowSpan?: number;
  columnSpan?: number;
  columnHeader?: boolean;
  /** For a figure: where it is, in the page's own coordinates. */
  bbox?: number[];
  /** Where it starts on its page, to put annotations in among the text. */
  top?: number;
}
type MadeKid = Made | { mcid: number; page: number } | { object: Obj; page: number };

/** A place on a page that content may belong to. */
interface Region {
  box: Rect;
  kind: "text" | "picture";
  /** The element the operator's content goes into; null for an artifact. */
  take(op: PaintOp): Made | null;
  taken: boolean;
}

const made = (type: string, kids: MadeKid[] = []): Made => ({ type, kids });
const isMade = (kid: MadeKid): kid is Made => "type" in kid;
const area = (b: Rect) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
const overlap = (a: Rect, b: Rect) => area([Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])]);
const holds = (box: Rect, [x, y]: [number, number], slack: number) => x >= box[0] - slack && x <= box[2] + slack && y >= box[1] - slack && y <= box[3] + slack;
const distance = (box: Rect, [x, y]: [number, number]) => Math.hypot(Math.max(box[0] - x, 0, x - box[2]), Math.max(box[1] - y, 0, y - box[3]));

/** A rectangle of page space in the page's own coordinates. */
function userBox(doc: Doc, page: number, box: Rect): number[] {
  const [a, b, c, d, e, f] = pageTransform(doc, page);
  const det = a * d - b * c;
  const back = (x: number, y: number): [number, number] => [(d * (x - e) - c * (y - f)) / det, (a * (y - f) - b * (x - e)) / det];
  return boxAround([back(box[0], box[1]), back(box[2], box[3])]).map((n) => Math.round(n * 100) / 100);
}

// ---- One page ----------------------------------------------------------------

/** The elements a page's layout gives, in reading order, and the places that lead content into them. */
function regionsOf(doc: Doc, index: number, body: number, repeated: (p: Paragraph) => boolean) {
  const layout = pageLayout(doc, index, body);
  const top: Made[] = [];
  const regions: Region[] = [];
  /** A region whose element is `node` itself. */
  const plain = (box: Rect, node: Made | null, kind: Region["kind"] = "text"): Region => {
    const region: Region = { box, kind, taken: false, take: () => node };
    regions.push(region);
    return region;
  };
  const add = (node: Made, box: Rect) => {
    node.top = box[1];
    top.push(node);
    return node;
  };
  for (const block of layout.blocks) {
    if (block.kind === "picture") {
      const figure = add(made("Figure"), block.box);
      figure.bbox = userBox(doc, index, block.box);
      plain(block.box, figure, "picture");
    } else if (block.kind === "table") {
      const table = add(made("Table"), block.box);
      const left = (column: number) => block.columns.slice(0, column).reduce((s, w) => s + w, block.box[0]);
      const upper = (row: number) => block.rows.slice(0, row).reduce((s, h) => s + h, block.box[1]);
      for (let row = 0; row < block.rows.length; row++) {
        const tr = made("TR");
        tr.keep = true;
        table.kids.push(tr);
        for (const cell of block.cells.filter((c) => c.row === row).sort((a, b) => a.column - b.column)) {
          // The first row is taken for the headings of the columns.
          const td = made(row === 0 ? "TH" : "TD");
          Object.assign(td, { keep: true, rowSpan: cell.rowSpan, columnSpan: cell.columnSpan, columnHeader: row === 0 });
          tr.kids.push(td);
          plain([left(cell.column), upper(row), left(cell.column + cell.columnSpan), upper(row + cell.rowSpan)], td);
        }
      }
    } else if (block.marker && !block.heading) {
      const item = made("LI");
      const label = made("Lbl");
      const rest = made("LBody");
      item.kids.push(label, rest);
      add(item, block.box);
      const marker = block.marker;
      plain(block.box, rest).take = (op) => (op.text.trim() === marker ? label : rest);
    } else {
      plain(block.box, add(made(block.heading ? `H${block.heading}` : "P"), block.box));
    }
  }
  // Running heads and page numbers are artifacts; a title that only happens to stand high on its page is not.
  for (const [list, isHeader] of [[layout.header, true], [layout.footer, false]] as const) {
    for (const paragraph of list) {
      if (!paragraph.heading || repeated(paragraph)) plain(paragraph.box, null);
      else {
        const node = made(`H${paragraph.heading}`);
        node.top = paragraph.box[1];
        if (isHeader) top.unshift(node);
        else top.push(node);
        plain(paragraph.box, node);
      }
    }
  }
  return { top, regions };
}

interface Link {
  annotation: Obj;
  box: Rect;
  node: Made | null;
  /** The element it was put inside. */
  within: Made | null;
}

/** The annotations of a page that belong in the tree, each made an object of its own. */
function annotationsOf(doc: Doc, index: number): { annotation: Obj; subtype: string; box: Rect }[] {
  const page = doc.findPage(index);
  const list = page.get("Annots");
  if (!list.isArray()) return [];
  const [a, b, c, d, e, f] = pageTransform(doc, index);
  const found: { annotation: Obj; subtype: string; box: Rect }[] = [];
  for (let i = 0; i < list.length; i++) {
    let annotation = list.get(i);
    if (!annotation.isDictionary()) continue;
    const subtype = nameOf(annotation.get("Subtype"));
    // Pop-ups and hidden annotations are not read out.
    if (subtype === "Popup" || subtype === "PrinterMark" || numberOf(annotation.get("F")) & 2) continue;
    const rect = items(annotation.get("Rect")).map((n) => n.asNumber());
    if (rect.length < 4) continue;
    if (!annotation.isIndirect()) {
      annotation = doc.addObject(annotation);
      list.put(i, annotation);
    }
    const corners = [[rect[0], rect[1]], [rect[2], rect[3]]].map(([x, y]) => [x * a + y * c + e, x * b + y * d + f] as [number, number]);
    found.push({ annotation, subtype, box: boxAround(corners) });
  }
  return found;
}

/**
 * Put one page's content into elements. Gives the page's elements in reading
 * order and the changes to its streams.
 */
function tagPage(mupdf: Lib, doc: Doc, index: number, body: number, repeated: (p: Paragraph) => boolean): { top: Made[]; content: PageContent; splices: Splice[] } {
  const content = readPage(doc, index);
  survey(mupdf, doc, index, content);
  const { top, regions } = regionsOf(doc, index, body, repeated);
  const annotations = annotationsOf(doc, index);
  const links: Link[] = annotations.filter((a) => a.subtype === "Link").map((a) => ({ annotation: a.annotation, box: a.box, node: null, within: null }));
  const scanned = !content.ops.some((o) => o.type === "text" && o.text.trim());

  /** Text that no part of the layout covers is still text: it gets a paragraph. */
  let orphan: Made | null = null;
  let previous: Made | null = null;
  const textTarget = (op: PaintOp): Made | null => {
    if (!op.at) return previous;
    const texts = regions.filter((r) => r.kind === "text");
    const around = texts.filter((r) => holds(r.box, op.at!, 1.5)).sort((a, b) => area(a.box) - area(b.box))[0];
    const near = around ?? texts.filter((r) => distance(r.box, op.at!) <= 12).sort((a, b) => distance(a.box, op.at!) - distance(b.box, op.at!))[0];
    if (near) {
      near.taken = true;
      orphan = null;
      return near.take(op);
    }
    if (!op.text.trim()) return previous;
    if (!orphan) {
      orphan = made("P");
      orphan.top = op.box![1];
      top.push(orphan);
    }
    return orphan;
  };
  const pictureTarget = (op: PaintOp): Made | null => {
    const box = op.box;
    if (!box || area(box) < 4) return null;
    const pictures = regions.filter((r) => r.kind === "picture" && overlap(r.box, box) > 0.5 * Math.min(area(r.box), area(box)));
    const best = pictures.sort((a, b) => overlap(b.box, box) - overlap(a.box, box))[0];
    if (best) {
      best.taken = true;
      return best.take(op);
    }
    // On a page with no text a picture is what there is to read; otherwise one the layout passed over is decoration.
    if (!scanned || op.type !== "image") return null;
    const figure = made("Figure");
    figure.bbox = userBox(doc, index, box);
    figure.top = box[1];
    top.push(figure);
    return figure;
  };

  const targets = content.ops.map((op): Made | null | undefined => {
    // What is an artifact already stays as it is.
    if (op.artifact) return undefined;
    if (op.type === "text") {
      let node = textTarget(op);
      if (node) {
        previous = node;
        const link = op.box && area(op.box) > 0 ? links.find((l) => overlap(l.box, op.box!) > 0.6 * area(op.box!)) : undefined;
        if (link) {
          if (!link.node) {
            link.node = made("Link");
            link.within = node;
          }
          if (link.within === node) node = link.node;
        }
      }
      return node;
    }
    if (op.type === "image") return pictureTarget(op);
    return null;
  });
  // A form XObject is drawn by one operator, whatever is in it: it goes to what the layout found inside it that no other operator drew.
  content.ops.forEach((op, i) => {
    if (op.type !== "form" || op.artifact || !op.box) return;
    const centre = (r: Region): [number, number] => [(r.box[0] + r.box[2]) / 2, (r.box[1] + r.box[3]) / 2];
    const inside = regions.filter((r) => !r.taken && holds(op.box!, centre(r), 1) && r.take(op));
    for (const region of inside) region.taken = true;
    targets[i] = inside.length ? inside[0].take(op) : null;
  });

  // The marked content: one sequence for each stretch of operators with one home.
  const splices: Splice[] = [];
  let mcid = 0;
  for (let i = 0; i < content.ops.length; ) {
    const op = content.ops[i];
    const target = targets[i];
    if (target === undefined) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < content.ops.length && targets[j] === target && content.ops[j].run === op.run && content.ops[j].stream === op.stream) j++;
    const open = target ? `\n/${target.type} <</MCID ${mcid}>> BDC\n` : "\n/Artifact BMC\n";
    splices.push({ stream: op.stream, start: op.start, end: op.start, text: open });
    splices.push({ stream: op.stream, start: content.ops[j - 1].end, end: content.ops[j - 1].end, text: "\nEMC\n" });
    if (target) target.kids.push({ mcid: mcid++, page: index });
    i = j;
  }

  /** A link is the child of the element whose text it is on, in place of the text it takes. */
  for (const link of links) {
    if (link.node && link.within) {
      link.node.kids.push({ object: link.annotation, page: index });
      // In the order of the content: before the first of its parent's sequences that comes after its own.
      const first = link.node.kids.find((k): k is { mcid: number; page: number } => "mcid" in k)?.mcid ?? Infinity;
      const kids = link.within.kids;
      const at = kids.findIndex((k) => "mcid" in k && k.mcid > first);
      kids.splice(at < 0 ? kids.length : at, 0, link.node);
    }
  }
  /** Put an element that has no text of its own among the page's, by height. */
  const place = (node: Made, box: Rect) => {
    node.top = box[1];
    const middle = (box[1] + box[3]) / 2;
    const at = top.findIndex((n) => (n.top ?? 0) > middle);
    top.splice(at < 0 ? top.length : at, 0, node);
  };
  for (const link of links) {
    if (!link.node) place(made("P", [made("Link", [{ object: link.annotation, page: index }])]), link.box);
    describeLink(doc, link.annotation, link.node, content, targets);
  }
  for (const { annotation, subtype, box } of annotations) {
    if (subtype === "Link") continue;
    place(made(subtype === "Widget" ? "Form" : "Annot", [{ object: annotation, page: index }]), box);
  }
  return { top, content, splices };
}

/** A link says where it leads to someone who cannot see it: by its own text, or else its address. */
function describeLink(doc: Doc, annotation: Obj, node: Made | null, content: PageContent, targets: (Made | null | undefined)[]): void {
  if (textOf(annotation.get("Contents"))) return;
  const words = node
    ? content.ops.filter((_, i) => targets[i] === node).map((o) => o.text).join("").replace(/\s+/g, " ").trim()
    : "";
  const uri = textOf(annotation.get("A", "URI"));
  const text = words || uri;
  if (text) annotation.put("Contents", doc.newString(text));
}

// ---- The document -----------------------------------------------------------

/** Lists from items that follow one another, and nothing left that has nothing in it. */
function gathered(nodes: Made[]): Made[] {
  const out: Made[] = [];
  let list: Made | null = null;
  for (const node of nodes) {
    if (node.type === "LI") {
      if (!list) out.push((list = made("L")));
      list.kids.push(node);
    } else {
      list = null;
      out.push(node);
    }
  }
  return out;
}

function prune(node: Made): boolean {
  node.kids = node.kids.filter((kid) => !isMade(kid) || prune(kid));
  return node.keep === true || node.kids.length > 0;
}

/** Heading levels start at 1 and never skip one on the way down. */
function nestHeadings(nodes: Made[]): void {
  /** The level as judged from the type, and the level given. */
  const open: [number, number][] = [];
  for (const node of nodes) {
    const judged = /^H(\d)$/.exec(node.type)?.[1];
    if (!judged) continue;
    const level = Number(judged);
    while (open.length && open[open.length - 1][0] >= level) open.pop();
    const given = (open[open.length - 1]?.[1] ?? 0) + 1;
    open.push([level, given]);
    node.type = `H${given}`;
  }
}

/** Write the elements under `parent` as objects, noting what each piece of content and each object belongs to. */
function write(doc: Doc, node: Made, parent: Obj, marked: Map<number, Obj[]>, objects: { object: Obj; element: Obj }[]): Obj {
  const dictionary = doc.newDictionary();
  dictionary.put("Type", doc.newName("StructElem"));
  dictionary.put("S", doc.newName(node.type));
  dictionary.put("P", parent);
  const element = doc.addObject(dictionary);
  const pages = node.kids.filter((k): k is Exclude<MadeKid, Made> => !isMade(k)).map((k) => k.page);
  const own = pages.length ? pages[0] : null;
  if (own !== null) element.put("Pg", doc.findPage(own));
  const kids = node.kids.map((kid): Obj => {
    if (isMade(kid)) return write(doc, kid, element, marked, objects);
    const reference = doc.newDictionary();
    if ("mcid" in kid) {
      let of = marked.get(kid.page);
      if (!of) marked.set(kid.page, (of = []));
      of[kid.mcid] = element;
      if (kid.page === own) return doc.newInteger(kid.mcid);
      reference.put("Type", doc.newName("MCR"));
      reference.put("MCID", kid.mcid);
    } else {
      objects.push({ object: kid.object, element });
      reference.put("Type", doc.newName("OBJR"));
      reference.put("Obj", kid.object);
    }
    reference.put("Pg", doc.findPage(kid.page));
    return reference;
  });
  if (kids.length === 1) element.put("K", kids[0]);
  else if (kids.length) {
    const array = doc.newArray();
    for (const kid of kids) array.push(kid);
    element.put("K", array);
  }
  const spans = (node.rowSpan ?? 1) > 1 || (node.columnSpan ?? 1) > 1;
  if (node.columnHeader || spans || node.bbox) {
    const attributes = doc.newDictionary();
    attributes.put("O", doc.newName(node.bbox ? "Layout" : "Table"));
    if (node.bbox) {
      const box = doc.newArray();
      for (const n of node.bbox) box.push(doc.newReal(n));
      attributes.put("BBox", box);
      attributes.put("Placement", doc.newName("Block"));
    }
    if (node.columnHeader) attributes.put("Scope", doc.newName("Column"));
    if ((node.rowSpan ?? 1) > 1) attributes.put("RowSpan", node.rowSpan!);
    if ((node.columnSpan ?? 1) > 1) attributes.put("ColSpan", node.columnSpan!);
    element.put("A", attributes);
  }
  return element;
}

/** Take every trace of earlier tagging out of the document: the tree, and the numbers that led into it. */
function removeTags(doc: Doc): void {
  const root = doc.getTrailer().get("Root");
  root.delete("StructTreeRoot");
  for (let i = 0; i < doc.countPages(); i++) {
    const page = doc.findPage(i);
    page.delete("StructParents");
    for (const annotation of items(page.get("Annots"))) if (annotation.isDictionary()) annotation.delete("StructParent");
    const xobjects = page.getInheritable("Resources");
    if (xobjects.isDictionary() && xobjects.get("XObject").isDictionary()) {
      xobjects.get("XObject").forEach((object) => {
        if (object.isStream()) {
          object.delete("StructParents");
          object.delete("StructParent");
        }
      });
    }
    // Marked content keeps its other entries; only its number goes.
    if (!contentStreams(page).some((s) => /\/MCID\b|BDC/.test(s.readStream().asString()))) continue;
    const content = readPage(doc, i);
    splicePage(doc, i, content, content.marks.flatMap((mark): Splice[] => {
      if (mark.mcidAt) return [{ stream: mark.stream, start: mark.mcidAt[0], end: mark.mcidAt[1], text: "" }];
      return mark.named ? [{ stream: mark.stream, start: mark.start, end: mark.end, text: `\n/${mark.tag} BMC` }] : [];
    }));
  }
}

/** Tag every page. Returns how many elements of each type were made. */
export function autotag(mupdf: Lib, doc: Doc, options: { replace?: boolean; language?: string }): Record<string, number> {
  if (structRoot(doc) && !options.replace) throw new Error("This document is tagged already");
  removeTags(doc);
  const count = doc.countPages();
  const pages = Array.from({ length: count }, (_, i) => i);
  const body = bodySize(doc, pages);
  // Text at the top or bottom that comes again on other pages, numbers apart, is a running head or foot.
  const plain = (p: Paragraph) => p.runs.map((r) => r.text).join("").replace(/\d+/g, "#").trim();
  const seen = new Map<string, number>();
  for (const i of pages.slice(0, 40)) {
    if (count < 3) break;
    const layout = pageLayout(doc, i, body);
    for (const p of [...layout.header, ...layout.footer]) seen.set(plain(p), (seen.get(plain(p)) ?? 0) + 1);
  }
  const repeated = (p: Paragraph) => (seen.get(plain(p)) ?? 0) >= Math.max(3, Math.min(count, 40) * 0.6);

  const nodes: Made[] = [];
  for (const i of pages) {
    const { top, content, splices } = tagPage(mupdf, doc, i, body, repeated);
    splicePage(doc, i, content, splices);
    nodes.push(...top.filter(prune));
  }
  const document = made("Document", gathered(nodes));
  nestHeadings(document.kids as Made[]);

  const root = doc.getTrailer().get("Root");
  const dictionary = doc.newDictionary();
  dictionary.put("Type", doc.newName("StructTreeRoot"));
  const tree = doc.addObject(dictionary);
  root.put("StructTreeRoot", tree);
  const marked = new Map<number, Obj[]>();
  const objects: { object: Obj; element: Obj }[] = [];
  tree.put("K", write(doc, document, tree, marked, objects));
  const nums = doc.newArray();
  let key = 0;
  for (const [page, elements] of marked) {
    const array = doc.newArray();
    for (let i = 0; i < elements.length; i++) array.push(elements[i] ?? doc.newNull());
    doc.findPage(page).put("StructParents", key);
    nums.push(doc.newInteger(key++));
    nums.push(doc.addObject(array));
  }
  for (const { object, element } of objects) {
    object.put("StructParent", key);
    nums.push(doc.newInteger(key++));
    nums.push(element);
  }
  const parents = doc.newDictionary();
  parents.put("Nums", nums);
  tree.put("ParentTree", doc.addObject(parents));
  tree.put("ParentTreeNextKey", key);

  markMarked(doc);
  tabsByStructure(doc);
  if (options.language) root.put("Lang", doc.newString(options.language));

  const counts: Record<string, number> = {};
  const tally = (node: Made) => {
    counts[node.type] = (counts[node.type] ?? 0) + 1;
    node.kids.filter(isMade).forEach(tally);
  };
  tally(document);
  return counts;
}

export function markMarked(doc: Doc, marked = true): void {
  const info = doc.newDictionary();
  info.put("Marked", doc.newBoolean(marked));
  doc.getTrailer().get("Root").put("MarkInfo", info);
}

export function tabsByStructure(doc: Doc): void {
  for (let i = 0; i < doc.countPages(); i++) doc.findPage(i).put("Tabs", doc.newName("S"));
}
