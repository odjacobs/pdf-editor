/// Tags: the engine's part of accessibility: the tag tree, reading order, alternate text and the accessibility check.
import type * as MuPDF from "mupdf";
import type { EngineContext } from "./context";
import { useMupdf as useLayout } from "./layout";
import { autotag, markMarked, tabsByStructure } from "./tags-auto";
import { accessibilityCheck } from "./tags-check";
import { readPage, splicePage, type Splice } from "./tags-content";
import { reader } from "./tags-read";
import { adopt, readTree, structRoot, textOf, walk, writeKids, writeParentTree, type Element, type Kid, type Tree } from "./tags-tree";
import type { TagNode, TagsApi } from "./tags-types";

type Doc = MuPDF.PDFDocument;

/** Text previews are read from the first this many tagged pages: each one has to be drawn. */
const PREVIEW_PAGES = 60;
const TEXT_KEYS = { title: "T", alt: "Alt", actualText: "ActualText", lang: "Lang" } as const;

const xml = (text: string) => text.replace(/[\p{Cc}]/gu, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Put the title in the document's XMP metadata too, which is where PDF/UA looks for it. */
function setXmpTitle(doc: Doc, title: string): void {
  const root = doc.getTrailer().get("Root");
  const entry = `<dc:title xmlns:dc="http://purl.org/dc/elements/1.1/"><rdf:Alt><rdf:li xml:lang="x-default">${xml(title)}</rdf:li></rdf:Alt></dc:title>`;
  const old = root.get("Metadata");
  let packet = old.isStream() ? old.readStream().asString() : "";
  if (/<dc:title[\s>]/.test(packet)) packet = packet.replace(/<dc:title[\s>][\s\S]*?<\/dc:title>/, () => entry);
  else if (packet.includes("</rdf:Description>")) packet = packet.replace("</rdf:Description>", () => entry + "</rdf:Description>");
  else {
    packet =
      '<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>\n<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
      `<rdf:Description rdf:about="">${entry}</rdf:Description></rdf:RDF></x:xmpmeta>\n<?xpacket end="w"?>`;
  }
  const dictionary = doc.newDictionary();
  dictionary.put("Type", doc.newName("Metadata"));
  dictionary.put("Subtype", doc.newName("XML"));
  root.put("Metadata", doc.addRawStream(new TextEncoder().encode(packet), dictionary));
}

export function tagsApi(ctx: EngineContext): TagsApi {
  useLayout(ctx.mupdf);

  /** The tree made ready for changing, and an element of it. */
  const forChange = (d: Doc, id: number): { tree: Tree; element: Element } => {
    const tree = readTree(d, true);
    const element = id === 0 ? tree?.root : tree?.elements.get(id);
    if (!tree || !element) throw new Error("The document no longer contains that tag");
    return { tree, element };
  };

  const detach = (d: Doc, element: Element) => {
    const parent = element.parent!;
    const at = parent.kids.findIndex((k) => k.kind === "element" && k.element === element);
    const [kid] = parent.kids.splice(at, 1);
    writeKids(d, parent);
    return kid;
  };

  /** Put a child at `index` among the elements under `parent`. */
  const attach = (d: Doc, parent: Element, kid: Kid, index: number) => {
    const siblings = parent.kids.flatMap((k, i) => (k.kind === "element" ? [i] : []));
    parent.kids.splice(index < siblings.length ? siblings[Math.max(0, index)] : parent.kids.length, 0, adopt(d, parent, kid));
    writeKids(d, parent);
  };

  const move = (d: Doc, element: Element, parent: Element, index: number) => {
    for (let up: Element | null = parent; up; up = up.parent) if (up === element) throw new Error("You cannot move a tag into itself");
    attach(d, parent, detach(d, element), index);
  };

  /** Take an element out of the tree and its content out of the tagged content. */
  const remove = (d: Doc, tree: Tree, element: Element, content: "artifact" | "untagged") => {
    const read = reader(ctx.mupdf, d);
    const sequences = new Map<number, Set<number>>();
    walk(element, (e) => {
      for (const kid of e.kids) {
        if (kid.kind === "object") kid.object.delete("StructParent");
        else if (kid.kind === "mcid" && !kid.stream) {
          const page = read.pageOf(kid.page);
          if (page === null) continue;
          if (!sequences.has(page)) sequences.set(page, new Set());
          sequences.get(page)!.add(kid.mcid);
        }
      }
    });
    detach(d, element);
    for (const [page, mcids] of sequences) {
      const found = readPage(d, page);
      splicePage(d, page, found, found.marks.flatMap((mark): Splice[] => {
        if (mark.mcid === null || !mcids.has(mark.mcid)) return [];
        if (content === "artifact") return [{ stream: mark.stream, start: mark.start, end: mark.end, text: "\n/Artifact BMC" }];
        if (mark.mcidAt) return [{ stream: mark.stream, start: mark.mcidAt[0], end: mark.mcidAt[1], text: "" }];
        return [{ stream: mark.stream, start: mark.start, end: mark.end, text: `\n/${mark.tag} BMC` }];
      }));
    }
    writeParentTree(d, tree);
  };

  return {
    accessibilityInfo() {
      const d = ctx.doc();
      const root = d.getTrailer().get("Root");
      const flag = (value: MuPDF.PDFObject) => value.isBoolean() && value.asBoolean();
      return {
        tagged: !!structRoot(d),
        marked: flag(root.get("MarkInfo", "Marked")),
        title: d.getMetaData("info:Title") ?? "",
        lang: textOf(root.get("Lang")),
        displayTitle: flag(root.get("ViewerPreferences", "DisplayDocTitle")),
      };
    },

    tagTree() {
      const d = ctx.doc();
      const tree = readTree(d);
      if (!tree) return { nodes: [], truncated: false };
      const read = reader(ctx.mupdf, d);
      let allowed = true;
      try {
        ctx.checkAllowed("copy");
      } catch {
        allowed = false;
      }
      const previewed = new Set<number>();
      const preview = (e: Element) => {
        if (!allowed) return "";
        for (const kid of e.kids) {
          if (kid.kind !== "mcid") continue;
          const page = read.pageOf(kid.page);
          if (page === null) continue;
          if (!previewed.has(page) && previewed.size >= PREVIEW_PAGES) return "";
          previewed.add(page);
        }
        return read.textOfElement(e, false);
      };
      const node = (e: Element): TagNode => {
        const value = (key: string) => textOf(e.object.get(key)) || undefined;
        return {
          id: e.id,
          type: e.type,
          standardType: e.standardType,
          title: value("T"),
          alt: value("Alt"),
          // The words themselves: not given out of a document that may not be copied from.
          actualText: allowed ? value("ActualText") : undefined,
          lang: value("Lang"),
          pages: read.pagesOf(e),
          text: preview(e),
          content: e.kids.filter((k) => k.kind !== "element").length,
          children: e.kids.flatMap((k) => (k.kind === "element" ? [node(k.element)] : [])),
        };
      };
      return { nodes: tree.root.kids.flatMap((k) => (k.kind === "element" ? [node(k.element)] : [])), truncated: tree.truncated };
    },

    tagPlaces(id) {
      const d = ctx.doc();
      const element = readTree(d)?.elements.get(id);
      return element ? reader(ctx.mupdf, d).places(element) : [];
    },

    setTagProperties(id, properties) {
      return ctx.edit(
        "Change tag",
        (d) => {
          const { element } = forChange(d, id);
          if (properties.type !== undefined) {
            const type = properties.type.trim();
            if (!type) throw new Error("A tag must have a type");
            element.object.put("S", d.newName(type));
          }
          for (const [name, key] of Object.entries(TEXT_KEYS)) {
            const value = properties[name as keyof typeof TEXT_KEYS];
            if (value === undefined) continue;
            if (value) element.object.put(key, d.newString(value));
            else element.object.delete(key);
          }
        },
        false,
      );
    },

    moveTag(id, parent, index) {
      return ctx.edit(
        "Move tag",
        (d) => {
          const { tree, element } = forChange(d, id);
          const to = parent === 0 ? tree.root : tree.elements.get(parent);
          if (!to || element === tree.root) throw new Error("The document no longer contains that tag");
          move(d, element, to, index);
        },
        false,
      );
    },

    deleteTag(id, content) {
      return ctx.edit(
        "Delete tag",
        (d) => {
          const { tree, element } = forChange(d, id);
          if (element === tree.root) throw new Error("The document no longer contains that tag");
          remove(d, tree, element, content);
        },
        false,
      );
    },

    setAccessibilityProperties(properties) {
      return ctx.edit(
        "Accessibility properties",
        (d) => {
          const root = d.getTrailer().get("Root");
          if (properties.title !== undefined) {
            d.setMetaData("info:Title", properties.title);
            setXmpTitle(d, properties.title);
          }
          if (properties.lang !== undefined) {
            if (properties.lang) root.put("Lang", d.newString(properties.lang));
            else root.delete("Lang");
          }
          if (properties.displayTitle !== undefined) {
            let preferences = root.get("ViewerPreferences");
            if (!preferences.isDictionary()) {
              root.put("ViewerPreferences", d.newDictionary());
              preferences = root.get("ViewerPreferences");
            }
            preferences.put("DisplayDocTitle", d.newBoolean(properties.displayTitle));
          }
          if (properties.marked !== undefined) markMarked(d, properties.marked);
        },
        false,
      );
    },

    setTabsToStructure() {
      return ctx.edit("Set tab order from tags", (d) => tabsByStructure(d), false);
    },

    autotag(options = {}) {
      let counts: Record<string, number> = {};
      const info = ctx.edit("Tag the document", (d) => void (counts = autotag(ctx.mupdf, d, options)), false);
      return { info, counts, figures: counts.Figure ?? 0 };
    },

    readingOrder(page) {
      const d = ctx.doc();
      const [index] = ctx.checkIndices([page], d.countPages());
      const tree = readTree(d);
      if (!tree) return [];
      const read = reader(ctx.mupdf, d);
      let allowed = true;
      try {
        ctx.checkAllowed("copy");
      } catch {
        allowed = false;
      }
      return read.regions(tree, index).map((e) => ({ ...read.region(e, index), ...(!allowed && { text: "" }) }));
    },

    moveRegion(page, id, by) {
      return ctx.edit(
        "Change reading order",
        (d) => {
          const { tree, element } = forChange(d, id);
          const [index] = ctx.checkIndices([page], d.countPages());
          const regions = reader(ctx.mupdf, d).regions(tree, index);
          const at = regions.indexOf(element);
          const other = regions[at + by];
          if (at < 0 || !other) throw new Error("You cannot move it farther");
          // Out first, so that its neighbour's place is counted without it.
          const kid = detach(d, element);
          const parent = other.parent!;
          const siblings = parent.kids.flatMap((k) => (k.kind === "element" ? [k.element] : []));
          attach(d, parent, kid, siblings.indexOf(other) + (by > 0 ? 1 : 0));
        },
        false,
      );
    },

    setRegionType(id, type) {
      return ctx.edit(
        type === "Artifact" ? "Delete tag" : "Change tag",
        (d) => {
          const { tree, element } = forChange(d, id);
          if (element === tree.root) throw new Error("The document no longer contains that tag");
          if (type === "Artifact") return remove(d, tree, element, "artifact");
          // All it holds, out of whatever it was built of; links and fields keep their own elements.
          const content: Kid[] = [];
          const gather = (e: Element) => {
            for (const kid of e.kids) {
              if (kid.kind !== "element" || ["Link", "Form", "Annot"].includes(kid.element.standardType)) content.push(kid);
              else gather(kid.element);
            }
          };
          gather(element);
          const child = (parent: Element, name: string): Element => {
            const dictionary = d.newDictionary();
            dictionary.put("Type", d.newName("StructElem"));
            dictionary.put("S", d.newName(name));
            dictionary.put("P", parent.object);
            const object = d.addObject(dictionary);
            if (parent.page) object.put("Pg", parent.page);
            const made: Element = { id: object.asIndirect(), object, parent, type: name, standardType: name, page: parent.page, kids: [] };
            parent.kids.push({ kind: "element", raw: object, element: made });
            return made;
          };
          element.object.put("S", d.newName(type));
          element.object.delete("A");
          element.kids = [];
          const inner = type === "L" ? ["LI", "LBody"] : type === "Table" ? ["TR", "TD"] : [];
          const chain = [element];
          for (const name of inner) chain.push(child(chain[chain.length - 1], name));
          const holder = chain[chain.length - 1];
          holder.kids = content.map((kid) => adopt(d, holder, kid));
          for (const e of chain) writeKids(d, e);
          writeParentTree(d, tree);
        },
        false,
      );
    },

    figures() {
      const d = ctx.doc();
      const tree = readTree(d);
      if (!tree) return [];
      const read = reader(ctx.mupdf, d);
      return [...tree.elements.values()]
        .filter((e) => e.standardType === "Figure" || e.standardType === "Formula")
        .map((e) => ({
          id: e.id,
          place: read.places(e)[0] ?? null,
          alt: textOf(e.object.get("Alt")),
          actualText: textOf(e.object.get("ActualText")),
        }));
    },

    accessibilityCheck() {
      const d = ctx.doc();
      return accessibilityCheck(ctx.mupdf, d, ctx.security(), reader(ctx.mupdf, d));
    },
  };
}

