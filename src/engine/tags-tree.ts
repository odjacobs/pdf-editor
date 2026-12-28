/// The structure tree of a PDF (ISO 32000-1, 14.7): reading it as elements
/// with their children, and writing back the parts that changes need,
/// including the parent tree that leads from page content to elements.
import type * as MuPDF from "mupdf";

type Doc = MuPDF.PDFDocument;
type Obj = MuPDF.PDFObject;

export type Kid =
  | { kind: "element"; raw: Obj; element: Element }
  /** Marked content of a page, or of the form XObject `stream`. */
  | { kind: "mcid"; raw: Obj; mcid: number; page: Obj | null; stream: Obj | null }
  /** A whole object: an annotation or an XObject. */
  | { kind: "object"; raw: Obj; object: Obj; page: Obj | null };

export interface Element {
  id: number;
  /** The element's dictionary; a reference once the tree has been read for changing. */
  object: Obj;
  parent: Element | null;
  type: string;
  standardType: string;
  /** Its own /Pg, or the one it takes from above. */
  page: Obj | null;
  kids: Kid[];
}

export interface Tree {
  /** The StructTreeRoot, as an element with id 0 whose children are the top of the tree. */
  root: Element;
  elements: Map<number, Element>;
  truncated: boolean;
}

const MOST = 100_000;
const DEEPEST = 100;

export const nameOf = (value: Obj): string => (value.isName() ? value.asName() : "");
export const textOf = (value: Obj): string => (value.isString() ? value.asString() : "");
export const numberOf = (value: Obj): number => (value.isNumber() ? value.asNumber() : 0);
export const items = (value: Obj): Obj[] => (value.isArray() ? Array.from({ length: value.length }, (_, i) => value.get(i)) : value.isNull() ? [] : [value]);

export function structRoot(doc: Doc): Obj | null {
  const root = doc.getTrailer().get("Root", "StructTreeRoot");
  return root.isDictionary() ? root : null;
}

function standardOf(roleMap: Obj, type: string): string {
  let at = type;
  for (let i = 0; i < 16 && roleMap.isDictionary(); i++) {
    const to = roleMap.get(at);
    if (!to.isName() || to.asName() === at) break;
    at = to.asName();
  }
  return at;
}

const isElement = (value: Obj) => value.isDictionary() && value.get("S").isName();

/**
 * Read the structure tree; null when there is none. With `change`, every
 * element is made an object of its own and told its page, so that it can be
 * moved anywhere without losing either.
 */
export function readTree(doc: Doc, change = false): Tree | null {
  const top = structRoot(doc);
  if (!top) return null;
  const roleMap = top.get("RoleMap");
  const elements = new Map<number, Element>();
  const seen = new Set<number>();
  let direct = 0;
  let count = 0;
  let truncated = false;

  const kidsOf = (element: Element, depth: number): Kid[] => {
    const kids: Kid[] = [];
    for (const raw of items(element.object.get("K"))) {
      if (raw.isNumber()) {
        kids.push({ kind: "mcid", raw, mcid: raw.asNumber(), page: element.page, stream: null });
        continue;
      }
      if (!raw.isDictionary()) continue;
      const type = nameOf(raw.get("Type"));
      const page = raw.get("Pg").isNull() ? element.page : raw.get("Pg");
      if (type === "MCR") {
        const stream = raw.get("Stm");
        kids.push({ kind: "mcid", raw, mcid: numberOf(raw.get("MCID")), page, stream: stream.isNull() ? null : stream });
      } else if (type === "OBJR") {
        kids.push({ kind: "object", raw, object: raw.get("Obj"), page });
      } else if (isElement(raw)) {
        const child = read(raw, element, depth + 1);
        if (child) kids.push({ kind: "element", raw: child.object, element: child });
      }
    }
    return kids;
  };

  const read = (object: Obj, parent: Element, depth: number): Element | null => {
    const number = object.isIndirect() ? object.asIndirect() : 0;
    if (number) {
      // A tree that leads back into itself is followed once.
      if (seen.has(number)) return null;
      seen.add(number);
    }
    if (depth > DEEPEST || ++count > MOST) {
      truncated = true;
      return null;
    }
    const id = number || --direct;
    let dictionary = object;
    if (change) {
      if (!number) dictionary = doc.addObject(object);
      dictionary.put("P", parent.id ? parent.object : doc.getTrailer().get("Root").get("StructTreeRoot"));
    }
    const type = nameOf(dictionary.get("S"));
    const own = dictionary.get("Pg");
    const element: Element = { id, object: dictionary, parent, type, standardType: standardOf(roleMap, type), page: own.isNull() ? parent.page : own, kids: [] };
    elements.set(id, element);
    element.kids = kidsOf(element, depth);
    if (change) {
      if (own.isNull() && element.page && element.kids.some((k) => k.kind !== "element" && k.raw.isNumber())) dictionary.put("Pg", element.page);
      if (element.kids.some((k) => k.kind === "element" && !k.raw.isIndirect())) throw new Error("The program cannot read the tags");
      writeKids(doc, element);
    }
    return element;
  };

  const root: Element = { id: 0, object: top, parent: null, type: "StructTreeRoot", standardType: "StructTreeRoot", page: null, kids: [] };
  for (const raw of items(top.get("K"))) {
    if (!isElement(raw)) continue;
    const child = read(raw, root, 1);
    if (child) root.kids.push({ kind: "element", raw: child.object, element: child });
  }
  if (change) {
    if (truncated) throw new Error("This document has too many tags. The program cannot change them.");
    writeKids(doc, root);
  }
  return { root, elements, truncated };
}

/** Write an element's /K from its list of children. */
export function writeKids(doc: Doc, element: Element): void {
  const { object, kids } = element;
  if (!kids.length) object.delete("K");
  else if (kids.length === 1) object.put("K", kids[0].raw);
  else {
    const array = doc.newArray();
    for (const kid of kids) array.push(kid.raw);
    object.put("K", array);
  }
}

const samePage = (a: Obj | null, b: Obj | null) => !!a && !!b && a.asIndirect() === b.asIndirect();

/** A child as it must be written under `element`: a bare number only where the element's own page is meant. */
export function adopt(doc: Doc, element: Element, kid: Kid): Kid {
  if (kid.kind === "element") {
    kid.element.parent = element;
    kid.element.object.put("P", element.object);
    return kid;
  }
  if (kid.kind === "object") {
    const reference = doc.newDictionary();
    reference.put("Type", doc.newName("OBJR"));
    reference.put("Obj", kid.object);
    if (kid.page) reference.put("Pg", kid.page);
    return { ...kid, raw: reference };
  }
  if (!kid.stream && samePage(kid.page, element.object.get("Pg").isNull() ? null : element.object.get("Pg"))) {
    return { ...kid, raw: doc.newInteger(kid.mcid) };
  }
  const reference = doc.newDictionary();
  reference.put("Type", doc.newName("MCR"));
  reference.put("MCID", kid.mcid);
  if (kid.page) reference.put("Pg", kid.page);
  if (kid.stream) reference.put("Stm", kid.stream);
  return { ...kid, raw: reference };
}

/** Every element under and including this one, in reading order. */
export function walk(element: Element, visit: (e: Element) => void): void {
  visit(element);
  for (const kid of element.kids) if (kid.kind === "element") walk(kid.element, visit);
}

/**
 * Write the parent tree afresh from the elements: for each page (and tagged
 * form XObject) the element of each MCID, and for each tagged object its
 * element. Needed after any change that moves content between elements.
 */
export function writeParentTree(doc: Doc, tree: Tree): void {
  const marked = new Map<number, { holder: Obj; elements: Obj[] }>();
  const objects = new Map<number, { object: Obj; element: Obj }>();
  walk(tree.root, (element) => {
    for (const kid of element.kids) {
      if (kid.kind === "mcid") {
        const holder = kid.stream ?? kid.page;
        if (!holder?.isIndirect()) continue;
        let entry = marked.get(holder.asIndirect());
        if (!entry) marked.set(holder.asIndirect(), (entry = { holder, elements: [] }));
        entry.elements[kid.mcid] = element.object;
      } else if (kid.kind === "object" && kid.object.isIndirect()) {
        objects.set(kid.object.asIndirect(), { object: kid.object, element: element.object });
      }
    }
  });
  const entries = new Map<number, Obj>();
  let next = 0;
  /** The number an object already has, if nothing else has taken it. */
  const keyFor = (holder: Obj, name: string): number => {
    const own = holder.get(name);
    let key = own.isNumber() ? own.asNumber() : -1;
    if (key < 0 || entries.has(key)) {
      while (entries.has(next)) next++;
      key = next;
      holder.put(name, key);
    }
    return key;
  };
  const wanted = [
    ...[...marked.values()].map((m) => ({ holder: m.holder, name: "StructParents", value: () => {
      const array = doc.newArray();
      for (let i = 0; i < m.elements.length; i++) array.push(m.elements[i] ?? doc.newNull());
      return doc.addObject(array);
    } })),
    ...[...objects.values()].map((o) => ({ holder: o.object, name: "StructParent", value: () => o.element })),
  ];
  // Those that have a number keep it before any new one is handed out.
  wanted.sort((a, b) => Number(b.holder.get(b.name).isNumber()) - Number(a.holder.get(a.name).isNumber()));
  for (const w of wanted) entries.set(keyFor(w.holder, w.name), w.value());
  const nums = doc.newArray();
  const keys = [...entries.keys()].sort((a, b) => a - b);
  for (const key of keys) {
    nums.push(doc.newInteger(key));
    nums.push(entries.get(key)!);
  }
  const parents = doc.newDictionary();
  parents.put("Nums", nums);
  tree.root.object.put("ParentTree", doc.addObject(parents));
  tree.root.object.put("ParentTreeNextKey", keys.length ? keys[keys.length - 1] + 1 : 0);
}
