/// Reading what the tags hold: where on the pages an element's content is,
/// what it says, and which regions of a page a screen reader goes through.
import type * as MuPDF from "mupdf";
import { boxAround, pageTransform, readPage, survey, unite } from "./tags-content";
import { items, walk, type Element, type Tree } from "./tags-tree";
import type { ReadingRegion, TagPlace } from "./tags-types";
import type { Rect } from "./types";

type Lib = typeof MuPDF;
type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;

/** Types that only group others: a reader goes through them to what they hold. */
const GROUPING = new Set(["StructTreeRoot", "Document", "DocumentFragment", "Part", "Art", "Sect", "Div", "NonStruct", "Private", "Aside"]);

/** What one call has read of the pages, so that no page is read twice. Not to be kept between calls. */
export function reader(mupdf: Lib, doc: Doc) {
  const numbers = new Map<number, number>();
  for (let i = 0; i < doc.countPages(); i++) numbers.set(doc.findPage(i).asIndirect(), i);
  const pageOf = (page: Obj | null): number | null => (page?.isIndirect() ? (numbers.get(page.asIndirect()) ?? null) : null);
  const read = new Map<number, Map<number, { box: Rect | null; text: string }>>();

  /** The box and text of each MCID of a page. */
  const marked = (index: number) => {
    let found = read.get(index);
    if (found) return found;
    read.set(index, (found = new Map()));
    const content = readPage(doc, index);
    survey(mupdf, doc, index, content);
    for (const op of content.ops) {
      if (op.mcid === null) continue;
      let entry = found.get(op.mcid);
      if (!entry) found.set(op.mcid, (entry = { box: null, text: "" }));
      if (op.box) entry.box = unite(entry.box, op.box);
      entry.text += op.text;
    }
    return found;
  };

  const annotationBox = (index: number, object: Obj): Rect | null => {
    const rect = items(object.get("Rect")).map((n) => n.asNumber());
    if (rect.length < 4) return null;
    const [a, b, c, d, e, f] = pageTransform(doc, index);
    return boxAround([[rect[0], rect[1]], [rect[2], rect[3]]].map(([x, y]) => [x * a + y * c + e, x * b + y * d + f]));
  };

  /** The boxes around an element's content and that of all under it, by page; only of `only` when given. */
  const places = (element: Element, only?: number): TagPlace[] => {
    const boxes = new Map<number, Rect>();
    walk(element, (e) => {
      for (const kid of e.kids) {
        if (kid.kind === "element" || (kid.kind === "mcid" && kid.stream)) continue;
        const page = pageOf(kid.page);
        if (page === null || (only !== undefined && page !== only)) continue;
        const box = kid.kind === "mcid" ? marked(page).get(kid.mcid)?.box : annotationBox(page, kid.object);
        if (box) boxes.set(page, unite(boxes.get(page) ?? null, box));
      }
    });
    return [...boxes].sort((a, b) => a[0] - b[0]).map(([page, box]) => ({ page, box }));
  };

  const pagesOf = (element: Element): number[] => {
    const found = new Set<number>();
    walk(element, (e) => {
      for (const kid of e.kids) {
        const page = kid.kind === "element" ? null : pageOf(kid.page);
        if (page !== null) found.add(page);
      }
    });
    return [...found].sort((a, b) => a - b);
  };

  /** The text of an element's own content, and with `deep` of all under it; on one page when given. */
  const textOfElement = (element: Element, deep: boolean, only?: number, limit = 80): string => {
    let text = "";
    const gather = (e: Element) => {
      for (const kid of e.kids) {
        if (text.length >= limit) return;
        if (kid.kind === "element") {
          if (deep) gather(kid.element);
        } else if (kid.kind === "mcid" && !kid.stream) {
          const page = pageOf(kid.page);
          if (page !== null && (only === undefined || page === only)) text += (marked(page).get(kid.mcid)?.text ?? "") + " ";
        }
      }
    };
    gather(element);
    return text.replace(/\s+/g, " ").trim().slice(0, limit);
  };

  /** The elements a page is read by, in the order of the tags. */
  const regions = (tree: Tree, index: number): Element[] => {
    const found: Element[] = [];
    const onPage = (element: Element) => pagesOf(element).includes(index);
    const visit = (element: Element) => {
      const holdsContent = element.kids.some((k) => k.kind !== "element" && pageOf(k.page) === index);
      if (element.id !== 0 && (!GROUPING.has(element.standardType) || holdsContent)) {
        if (onPage(element)) found.push(element);
      } else for (const kid of element.kids) if (kid.kind === "element") visit(kid.element);
    };
    visit(tree.root);
    return found;
  };

  const region = (element: Element, index: number): ReadingRegion => ({
    id: element.id,
    type: element.type,
    standardType: element.standardType,
    box: places(element, index)[0]?.box ?? [0, 0, 0, 0],
    text: textOfElement(element, true, index),
  });

  return { pageOf, marked, places, pagesOf, textOfElement, regions, region };
}
