/// Portfolio: the engine's part of portfolios: a PDF that is a collection of
/// files. Every change rewrites the name tree (and the folder tree where it
/// changes) from what was read, and draws the cover page again if it is ours.
///
/// A file specification or collection item is never changed where it is, but
/// replaced by a changed copy: saving merges objects that are exactly alike,
/// so two files may share one.
import type * as MuPDF from "mupdf";
import type { EngineContext } from "./context";
import type { PortfolioApi, PortfolioFieldKind, PortfolioNewFile, PortfolioSort, PortfolioView } from "./portfolio-types";
import { coverPdf, refreshCover } from "./portfolio-cover";
import { entries, fileName, folderOf, folderTree, isoDate, ownValues, pdfDate, readPortfolio, root, schema, splitKey, streamOf, SUBTYPES, textOf, USUAL_FIELDS, type Entry, type Folder } from "./portfolio-read";

/** Entries in one leaf of the name tree; a longer list is split. */
const LEAF = 64;

const MIME: Record<string, string> = {
  pdf: "application/pdf",
  txt: "text/plain",
  csv: "text/csv",
  md: "text/markdown",
  htm: "text/html",
  html: "text/html",
  xml: "application/xml",
  json: "application/json",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  svg: "image/svg+xml",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
};
const mimeOf = (name: string) => MIME[name.slice(name.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream";

/** A name fit for a file: no path, no characters that cannot be seen. */
function cleanName(name: string): string {
  const base = name.split(/[\\/]/).pop()!.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  return base.replace(/^\.+$/, "") || "file";
}

/** A folder's name, held to what extension level 3 allows. */
function folderName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("The folder must have a name.");
  if (trimmed.length > 255) throw new Error("A folder name can have a maximum of 255 characters.");
  if (/[\\/:*"<>|\p{Cc}]/u.test(trimmed) || trimmed.endsWith(".")) throw new Error('A folder name cannot contain \\ / : * " < > | and cannot end with a period.');
  return trimmed;
}

const same = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "accent" }) === 0;

/** `name`, or with a number after it where another has it already. */
function unused(name: string, taken: (candidate: string) => boolean): string {
  const dot = name.lastIndexOf(".");
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  let candidate = name;
  for (let n = 2; taken(candidate); n++) candidate = `${stem} (${n})${extension}`;
  return candidate;
}

/** A new dictionary with the same entries. */
function copyOf(doc: MuPDF.PDFDocument, dictionary: MuPDF.PDFObject): MuPDF.PDFObject {
  const copy = doc.newDictionary();
  if (dictionary.isDictionary()) dictionary.forEach((value, key) => copy.put(key, value));
  return copy;
}

/** A key as UTF-16 with its byte order mark, as PDF writes text that needs it. */
function utf16(text: string): Uint8Array {
  const out = new Uint8Array(2 + text.length * 2);
  out.set([0xfe, 0xff]);
  for (let i = 0; i < text.length; i++) out.set([text.charCodeAt(i) >> 8, text.charCodeAt(i) & 0xff], 2 + i * 2);
  return out;
}

/**
 * Write the EmbeddedFiles name tree with these entries, in the order of their
 * keys. The keys are all written the same way (all in UTF-16 as soon as one
 * needs it), so that the order of their bytes, which the standard sorts by, is
 * also the order of their characters, which some programs check instead.
 */
function writeTree(doc: MuPDF.PDFDocument, list: Entry[]) {
  let names = root(doc).get("Names");
  if (!names.isDictionary()) {
    root(doc).put("Names", doc.addObject(doc.newDictionary()));
    names = root(doc).get("Names");
  }
  if (!list.length) return names.delete("EmbeddedFiles");
  const wide = list.some((e) => /[^\x20-\x7e]/.test(e.key));
  const encode = (key: string) => (wide ? doc.newByteString(utf16(key)) : doc.newString(key));
  const sorted = list
    .map((e) => ({ key: e.key, keyObject: encode(e.key), spec: e.spec.isIndirect() ? e.spec : doc.addObject(e.spec) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  // The first document is named by the same bytes as its key.
  const collection = root(doc).get("Collection");
  if (collection.isDictionary() && collection.get("D").isString()) {
    const first = textOf(collection.get("D"));
    if (sorted.some((e) => e.key === first)) collection.put("D", encode(first));
  }
  const leaf = (part: typeof sorted) => {
    const node = doc.newDictionary();
    const pairs = doc.newArray();
    for (const e of part) {
      pairs.push(e.keyObject);
      pairs.push(e.spec);
    }
    node.put("Names", pairs);
    return node;
  };
  if (sorted.length <= LEAF) return names.put("EmbeddedFiles", doc.addObject(leaf(sorted)));
  const kids = doc.newArray();
  for (let at = 0; at < sorted.length; at += LEAF) {
    const part = sorted.slice(at, at + LEAF);
    const node = leaf(part);
    const limits = doc.newArray();
    limits.push(part[0].keyObject);
    limits.push(part[part.length - 1].keyObject);
    node.put("Limits", limits);
    kids.push(doc.addObject(node));
  }
  const top = doc.newDictionary();
  top.put("Kids", kids);
  names.put("EmbeddedFiles", doc.addObject(top));
}

/** The open document's files and folders, as one change works on them. */
interface State {
  doc: MuPDF.PDFDocument;
  list: Entry[];
  folders: Folder[];
  rootId: number;
  rootFolder: MuPDF.PDFObject | null;
}

function load(doc: MuPDF.PDFDocument): State {
  const tree = folderTree(doc);
  return { doc, list: entries(doc), folders: tree.folders, rootId: tree.rootId, rootFolder: tree.rootObject };
}

const knownFolders = (s: State) => new Set(s.folders.map((f) => f.id));
const folderAt = (s: State, key: string) => folderOf(key, knownFolders(s));

function entryAt(s: State, id: string): Entry {
  const entry = s.list.find((e) => e.id === id);
  if (!entry || !streamOf(entry.spec)) throw new Error("That file is no longer in the portfolio.");
  return entry;
}

function folderById(s: State, id: number): Folder {
  const folder = s.folders.find((f) => f.id === id);
  if (!folder) throw new Error("That folder is no longer in the portfolio.");
  return folder;
}

/** The names of the files in a folder, apart from one of them. */
const namesIn = (s: State, folder: number | null, but?: Entry) => s.list.filter((e) => e !== but && streamOf(e.spec) && folderAt(s, e.key) === folder).map(fileName);

/** The key under which a file of this name goes into a folder, unlike every other key. */
function keyFor(s: State, name: string, folder: number | null, but?: Entry): string {
  // A top-level name that happens to look like a folder's mark is given the root's.
  const mark = folder !== null ? `<${folder}>` : splitKey(name).folder !== null ? `<${s.rootId}>` : "";
  return mark + unused(name, (candidate) => s.list.some((e) => e !== but && e.key === mark + candidate));
}

function setKey(s: State, entry: Entry, key: string) {
  const collection = root(s.doc).get("Collection");
  const initial = collection.isDictionary() && textOf(collection.get("D")) === entry.key;
  entry.key = key;
  if (initial) collection.put("D", s.doc.newString(key));
}

/** Put a changed copy where a file specification was, in the name tree and among the catalog's associated files. */
function setSpec(s: State, entry: Entry, change: (spec: MuPDF.PDFObject) => void) {
  const spec = copyOf(s.doc, entry.spec);
  change(spec);
  const old = entry.spec.isIndirect() ? entry.spec.asIndirect() : 0;
  entry.spec = s.doc.addObject(spec);
  const associated = root(s.doc).get("AF");
  if (old && associated.isArray()) {
    for (let i = 0; i < associated.length; i++) {
      if (associated.get(i).isIndirect() && associated.get(i).asIndirect() === old) associated.put(i, entry.spec);
    }
  }
}

/** A new file specification holding a file. */
function newSpec(doc: MuPDF.PDFDocument, file: PortfolioNewFile, name: string, created: Date): MuPDF.PDFObject {
  const modified = file.modified ? new Date(file.modified) : new Date();
  const spec = doc.addEmbeddedFile(name, file.mimeType || mimeOf(name), file.bytes, created, Number.isNaN(modified.getTime()) ? new Date() : modified, true);
  spec.put("Type", "Filespec");
  spec.put("F", doc.newString(name));
  spec.put("UF", doc.newString(name));
  return spec;
}

/** Add files to the state, into a folder. */
function addTo(s: State, files: PortfolioNewFile[], folder: number | null) {
  const taken = new Set(namesIn(s, folder).map((n) => n.toLowerCase()));
  const keys = new Set(s.list.map((e) => e.key));
  for (const file of files) {
    const name = unused(cleanName(file.name), (candidate) => taken.has(candidate.toLowerCase()));
    taken.add(name.toLowerCase());
    const mark = folder !== null ? `<${folder}>` : splitKey(name).folder !== null ? `<${s.rootId}>` : "";
    const key = mark + unused(name, (candidate) => keys.has(mark + candidate));
    keys.add(key);
    s.list.push({ key, keyObject: s.doc.newString(key), spec: newSpec(s.doc, file, name, new Date()), id: key });
  }
}

/** Take files out of the list, and out of what else in the catalog holds them. */
function drop(s: State, gone: Set<Entry>) {
  const collection = root(s.doc).get("Collection");
  if (collection.isDictionary() && [...gone].some((e) => e.key === textOf(collection.get("D")))) collection.delete("D");
  const numbers = new Set([...gone].flatMap((e) => (e.spec.isIndirect() ? [e.spec.asIndirect()] : [])));
  const associated = root(s.doc).get("AF");
  if (associated.isArray()) {
    for (let i = associated.length - 1; i >= 0; i--) if (associated.get(i).isIndirect() && numbers.has(associated.get(i).asIndirect())) associated.delete(i);
  }
  s.list = s.list.filter((e) => !gone.has(e));
}

/** Link the folders to one another as they now are, making or taking away the root as needed. */
function writeFolders(s: State) {
  const collection = root(s.doc).get("Collection");
  if (!s.folders.length) {
    collection.delete("Folders");
    return;
  }
  const rootFolder = s.rootFolder!;
  // The list of ids free for use is optional, and would now be wrong.
  rootFolder.delete("Free");
  const link = (parent: MuPDF.PDFObject, id: number | null) => {
    const children = s.folders.filter((f) => f.parent === id);
    if (children.length) parent.put("Child", children[0].object);
    else parent.delete("Child");
    children.forEach((folder, i) => {
      folder.object.put("Parent", parent);
      if (i + 1 < children.length) folder.object.put("Next", children[i + 1].object);
      else folder.object.delete("Next");
      link(folder.object, folder.id);
    });
  };
  link(rootFolder, null);
  collection.put("Folders", rootFolder);
  declareExtension(s.doc);
}

/** Folders are not in PDF 1.7 itself: the catalog says which extension they come from. */
function declareExtension(doc: MuPDF.PDFDocument) {
  let extensions = root(doc).get("Extensions");
  if (!extensions.isDictionary()) {
    root(doc).put("Extensions", doc.newDictionary());
    extensions = root(doc).get("Extensions");
  }
  const level = extensions.get("ADBE", "ExtensionLevel");
  if (level.isNumber() && level.asNumber() >= 3) return;
  const adobe = doc.newDictionary();
  adobe.put("BaseVersion", "1.7");
  adobe.put("ExtensionLevel", 3);
  extensions.put("ADBE", adobe);
  const header = /PDF (\d+)\.(\d+)/.exec(doc.getMetaData("format") ?? "");
  if (header && Number(header[1]) * 10 + Number(header[2]) < 17) root(doc).put("Version", "1.7");
}

/** The visible names of the files, as the cover lists them: folder by folder. */
function listing(s: State): string[] {
  const path = (id: number | null): string => {
    const folder = s.folders.find((f) => f.id === id);
    return folder ? `${path(folder.parent)}${folder.name}/` : "";
  };
  return s.list
    .filter((e) => streamOf(e.spec))
    .map((e) => path(folderAt(s, e.key)) + fileName(e))
    .sort((a, b) => a.localeCompare(b));
}

/** Give a document a collection dictionary with the usual columns, if it has none. */
function makeCollection(doc: MuPDF.PDFDocument) {
  const collection = doc.newDictionary();
  collection.put("Type", "Collection");
  root(doc).put("Collection", doc.addObject(collection));
  putSchema(doc, USUAL_FIELDS);
  collection.put("View", "D");
  putSort(doc, [{ key: "name", ascending: true }]);
}

function collectionOf(doc: MuPDF.PDFDocument): MuPDF.PDFObject {
  const collection = root(doc).get("Collection");
  if (!collection.isDictionary()) throw new Error("This document is not a portfolio.");
  return collection;
}

function putSchema(doc: MuPDF.PDFDocument, fields: typeof USUAL_FIELDS) {
  const before = collectionOf(doc).get("Schema");
  const dictionary = doc.newDictionary();
  dictionary.put("Type", "CollectionSchema");
  fields.forEach((field, i) => {
    const entry = copyOf(doc, before.isDictionary() ? before.get(field.key) : before);
    entry.put("Type", "CollectionField");
    entry.put("Subtype", SUBTYPES[field.kind]);
    entry.put("N", doc.newString(field.name));
    entry.put("O", i + 1);
    entry.put("V", field.visible);
    entry.put("E", field.editable);
    dictionary.put(field.key, entry);
  });
  collectionOf(doc).put("Schema", dictionary);
}

function putSort(doc: MuPDF.PDFDocument, sort: PortfolioSort[]) {
  if (!sort.length) return collectionOf(doc).delete("Sort");
  const dictionary = doc.newDictionary();
  dictionary.put("Type", "CollectionSort");
  if (sort.length === 1) {
    dictionary.put("S", doc.newName(sort[0].key));
    dictionary.put("A", sort[0].ascending);
  } else {
    const [names, ascending] = [doc.newArray(), doc.newArray()];
    for (const s of sort) {
      names.push(doc.newName(s.key));
      ascending.push(s.ascending);
    }
    dictionary.put("S", names);
    dictionary.put("A", ascending);
  }
  collectionOf(doc).put("Sort", dictionary);
}

/** A value as a collection item holds it for a column of this kind, or null if it cannot be one. */
function itemValue(doc: MuPDF.PDFDocument, kind: PortfolioFieldKind, value: string | number): MuPDF.PDFObject | null {
  if (kind === "number") {
    const number = typeof value === "number" ? value : value.trim() ? Number(value) : NaN;
    return Number.isFinite(number) ? (Number.isInteger(number) ? doc.newInteger(number) : doc.newReal(number)) : null;
  }
  const text = String(value);
  if (kind === "date") return Number.isNaN(Date.parse(text)) ? null : doc.newString(pdfDate(text));
  return doc.newString(text);
}

/** Change one value of a collection item, keeping its prefix; `undefined` takes it away. */
function putValue(doc: MuPDF.PDFDocument, item: MuPDF.PDFObject, key: string, data: MuPDF.PDFObject | undefined) {
  if (!data) return item.delete(key);
  const old = item.get(key);
  if (old.isDictionary()) {
    const subitem = copyOf(doc, old);
    subitem.put("D", data);
    item.put(key, subitem);
  } else item.put(key, data);
}

export function portfolioApi(ctx: EngineContext): PortfolioApi {
  /** A change to the files or folders of a portfolio, as one undo step. */
  function change(name: string, run: (s: State) => void, leavesTraces = false) {
    return ctx.edit(
      name,
      (d) => {
        collectionOf(d);
        const s = load(d);
        run(s);
        writeFolders(s);
        writeTree(d, s.list);
        refreshCover(ctx.mupdf, d, listing(s));
      },
      true,
      leavesTraces,
    );
  }

  /** A change to the collection dictionary alone. */
  const settle = (name: string, run: (d: MuPDF.PDFDocument, collection: MuPDF.PDFObject) => void, leavesTraces = false) =>
    ctx.edit(name, (d) => run(d, collectionOf(d)), false, leavesTraces);

  const putView = (collection: MuPDF.PDFObject, view: PortfolioView) => collection.put("View", view === "tiles" ? "T" : view === "hidden" ? "H" : "D");

  return {
    portfolio: () => readPortfolio(ctx.doc()),

    portfolioFileBytes(ids) {
      ctx.checkAllowed("copy");
      const byId = new Map(entries(ctx.doc()).map((e) => [e.id, e]));
      return ids.map((id) => {
        const stream = byId.has(id) ? streamOf(byId.get(id)!.spec) : null;
        if (!stream) throw new Error("That file is no longer in the document.");
        return ctx.toBytes(stream.readStream());
      });
    },

    portfolioThumbnail(id) {
      const entry = entries(ctx.doc()).find((e) => e.id === id);
      const thumb = entry?.spec.get("Thumb");
      if (!thumb?.isStream()) return null;
      try {
        const image = ctx.doc().loadImage(thumb);
        const pixmap = image.toPixmap();
        try {
          return pixmap.asPNG().slice();
        } finally {
          pixmap.destroy();
          image.destroy();
        }
      } catch {
        return null;
      }
    },

    portfolioAddFiles: (files, folder) =>
      change("Add files", (s) => {
        if (folder !== null) folderById(s, folder);
        addTo(s, files, folder);
      }),

    portfolioRemove: (files, folders = []) =>
      change(
        folders.length && !files.length ? "Delete folder" : "Delete files",
        (s) => {
          const gone = new Set(files.map((id) => entryAt(s, id)));
          const doomed = new Set(folders.map((id) => folderById(s, id).id));
          // Each folder comes after its parent, so one pass finds all that are inside.
          for (const folder of s.folders) if (folder.parent !== null && doomed.has(folder.parent)) doomed.add(folder.id);
          for (const entry of s.list) if (doomed.has(folderAt(s, entry.key) ?? NaN)) gone.add(entry);
          drop(s, gone);
          s.folders = s.folders.filter((f) => !doomed.has(f.id));
        },
        true,
      ),

    portfolioRenameFile: (id, name) =>
      change("Rename file", (s) => {
        const entry = entryAt(s, id);
        const folder = folderAt(s, entry.key);
        const wanted = cleanName(name);
        if (namesIn(s, folder, entry).some((n) => same(n, wanted))) throw new Error(`There is already a file with the name ${wanted} here.`);
        setSpec(s, entry, (spec) => {
          spec.put("F", s.doc.newString(wanted));
          spec.put("UF", s.doc.newString(wanted));
        });
        setKey(s, entry, keyFor(s, wanted, folder, entry));
      }),

    portfolioSetDetails: (id, details) =>
      change("Change file details", (s) => {
        const entry = entryAt(s, id);
        const fields = new Map(schema(s.doc).map((f) => [f.key, f]));
        setSpec(s, entry, (spec) => {
          if (details.description !== undefined) {
            if (details.description) spec.put("Desc", s.doc.newString(details.description));
            else spec.delete("Desc");
          }
          if (!details.values) return;
          const item = copyOf(s.doc, spec.get("CI"));
          item.put("Type", "CollectionItem");
          for (const [key, value] of Object.entries(details.values)) {
            const field = fields.get(key);
            if (!field || !ownValues(field.kind)) throw new Error("The column does not exist.");
            const data = value === null || value === "" ? undefined : itemValue(s.doc, field.kind, value);
            if (data === null) throw new Error(`${field.name} must have a ${field.kind}.`);
            putValue(s.doc, item, key, data);
          }
          spec.put("CI", item);
        });
      }),

    portfolioReplaceFile: (id, content) =>
      change(
        "Replace file content",
        (s) => {
          const entry = entryAt(s, id);
          const created = isoDate(textOf(streamOf(entry.spec)!.get("Params", "CreationDate")));
          const name = fileName(entry);
          const made = newSpec(s.doc, { ...content, name }, name, created ? new Date(created) : new Date());
          setSpec(s, entry, (spec) => {
            spec.put("EF", made.get("EF"));
            // Both were of the old contents.
            spec.delete("Thumb");
            spec.delete("RF");
          });
        },
        true,
      ),

    portfolioAddFolder: (name, parent) =>
      change("Add folder", (s) => {
        const wanted = folderName(name);
        if (parent !== null) folderById(s, parent);
        if (s.folders.some((f) => f.parent === parent && same(f.name, wanted))) throw new Error(`There is already a folder with the name ${wanted} here.`);
        if (!s.rootFolder) {
          const top = s.doc.newDictionary();
          top.put("Type", "Folder");
          top.put("ID", 0);
          top.put("Name", s.doc.newString("Root"));
          s.rootFolder = s.doc.addObject(top);
          s.rootId = 0;
        }
        const id = Math.max(s.rootId, ...s.folders.map((f) => f.id)) + 1;
        const now = pdfDate(new Date().toISOString());
        const object = s.doc.newDictionary();
        object.put("Type", "Folder");
        object.put("ID", id);
        object.put("Name", s.doc.newString(wanted));
        object.put("CreationDate", s.doc.newString(now));
        object.put("ModDate", s.doc.newString(now));
        s.folders.push({ id, name: wanted, parent, description: "", created: null, modified: null, object: s.doc.addObject(object) });
      }),

    portfolioRenameFolder: (id, name) =>
      change("Rename folder", (s) => {
        const folder = folderById(s, id);
        const wanted = folderName(name);
        if (s.folders.some((f) => f !== folder && f.parent === folder.parent && same(f.name, wanted))) throw new Error(`There is already a folder with the name ${wanted} here.`);
        folder.name = wanted;
        folder.object.put("Name", s.doc.newString(wanted));
        folder.object.put("ModDate", s.doc.newString(pdfDate(new Date().toISOString())));
      }),

    portfolioMove: (files, folders, to) =>
      change("Move files", (s) => {
        if (to !== null) folderById(s, to);
        const moving = files.map((id) => entryAt(s, id));
        for (const id of folders) {
          const folder = folderById(s, id);
          for (let at = to; at !== null; at = folderById(s, at).parent) if (at === id) throw new Error("You cannot move a folder into itself.");
          if (folder.parent === to) continue;
          if (s.folders.some((f) => f !== folder && f.parent === to && same(f.name, folder.name))) throw new Error(`There is already a folder with the name ${folder.name} there.`);
          folder.parent = to;
          // To the end, so that it still comes after its new parent, with what is in it after it.
          const inside = new Set([id]);
          for (const f of s.folders) if (f.parent !== null && inside.has(f.parent)) inside.add(f.id);
          s.folders = [...s.folders.filter((f) => !inside.has(f.id)), ...s.folders.filter((f) => inside.has(f.id))];
        }
        for (const entry of moving) {
          if (folderAt(s, entry.key) === to) continue;
          const taken = namesIn(s, to, entry);
          const old = fileName(entry);
          const name = unused(old, (candidate) => taken.some((n) => same(n, candidate)));
          if (name !== old) {
            setSpec(s, entry, (spec) => {
              spec.put("F", s.doc.newString(name));
              spec.put("UF", s.doc.newString(name));
            });
          }
          setKey(s, entry, keyFor(s, name, to, entry));
        }
      }),

    portfolioSetSchema(specs, sort, view) {
      // Removing a column takes its values out of the files, which a full rewrite must make good.
      const before = schema(ctx.doc());
      const kept = new Set(specs.map((f) => f.key));
      const removes = before.some((f) => ownValues(f.kind) && !kept.has(f.key));
      return change(
        "Change columns",
        (s) => {
          if (specs.some((f) => !f.name.trim())) throw new Error("Each column must have a name.");
          const used = new Set([...before.map((f) => f.key), ...specs.flatMap((f) => (f.key ? [f.key] : []))]);
          let next = 1;
          const fields = specs.map((f) => {
            let key = f.key;
            if (!key) {
              while (used.has(`f${next}`)) next++;
              used.add((key = `f${next}`));
            }
            return { key, name: f.name.trim(), kind: f.kind, visible: f.visible, editable: f.editable };
          });
          const now = new Map(fields.map((f) => [f.key, f]));
          // Values of a column that is gone, or whose kind has changed, are dropped or carried over.
          const changed = before.filter((f) => ownValues(f.kind) && now.get(f.key)?.kind !== f.kind);
          if (changed.length) {
            for (const entry of s.list) {
              const item = entry.spec.get("CI");
              if (!item.isDictionary() || !changed.some((f) => !item.get(f.key).isNull())) continue;
              setSpec(s, entry, (spec) => {
                const copy = copyOf(s.doc, item);
                for (const old of changed) {
                  let data = copy.get(old.key);
                  if (data.isNull()) continue;
                  if (data.isDictionary()) data = data.get("D");
                  const to = now.get(old.key)?.kind;
                  const value = data.isNumber() ? data.asNumber() : data.isString() ? (old.kind === "date" ? isoDate(data.asString()) : data.asString()) : null;
                  const carried = to && ownValues(to) && value !== null ? itemValue(s.doc, to, value) : null;
                  putValue(s.doc, copy, old.key, carried ?? undefined);
                }
                spec.put("CI", copy);
              });
            }
          }
          putSchema(s.doc, fields);
          const asked = sort ?? readPortfolio(s.doc).sort;
          putSort(s.doc, asked.filter((by) => now.has(by.key)));
          if (view) putView(collectionOf(s.doc), view);
        },
        removes,
      );
    },

    portfolioSetSort: (sort) =>
      settle("Sort portfolio", (d) => {
        const keys = new Set(schema(d).map((f) => f.key));
        if (sort.some((by) => !keys.has(by.key))) throw new Error("The column does not exist.");
        // A collection with no schema of its own is given one, so that the sort names something.
        if (!collectionOf(d).get("Schema").isDictionary()) putSchema(d, USUAL_FIELDS);
        putSort(d, sort);
      }),

    portfolioSetView: (view) => settle("Change portfolio view", (_d, collection) => void putView(collection, view)),

    portfolioSetInitial: (id) =>
      settle("Set first document", (d, collection) => {
        if (id === null) collection.delete("D");
        else collection.put("D", entryAt(load(d), id).keyObject);
      }),

    portfolioCreate(files, title = "Portfolio") {
      const doc = ctx.mupdf.Document.openDocument(coverPdf(ctx.mupdf, title, []), "application/pdf").asPDF()!;
      try {
        makeCollection(doc);
        const s = load(doc);
        addTo(s, files, null);
        writeTree(doc, s.list);
        refreshCover(ctx.mupdf, doc, listing(s));
        doc.setMetaData("info:Title", title);
        return ctx.toBytes(doc.saveToBuffer("garbage=4,compress=yes"));
      } finally {
        doc.destroy();
      }
    },

    portfolioMake: () =>
      ctx.edit(
        "Convert to portfolio",
        (d) => {
          if (root(d).get("Collection").isDictionary()) throw new Error("This document is already a portfolio.");
          makeCollection(d);
        },
        false,
      ),

    portfolioUnmake: () =>
      ctx.edit(
        "Convert to ordinary PDF",
        (d) => {
          collectionOf(d);
          const s = load(d);
          const path = (id: number | null): string => {
            const folder = s.folders.find((f) => f.id === id);
            return folder ? `${path(folder.parent)}${folder.name} - ` : "";
          };
          const known = knownFolders(s);
          const keys = new Set<string>();
          for (const entry of s.list) {
            // The folder's mark means nothing without the folders: its name goes into the key in words.
            const marked = splitKey(entry.key);
            const rest = marked.folder !== null && (marked.folder === s.rootId || known.has(marked.folder)) ? marked.rest : entry.key;
            const key = unused(path(folderOf(entry.key, known)) + rest, (candidate) => keys.has(candidate));
            keys.add(key);
            if (key !== entry.key) setKey(s, entry, key);
            if (!entry.spec.get("CI").isNull()) setSpec(s, entry, (spec) => spec.delete("CI"));
          }
          writeTree(d, s.list);
          root(d).delete("Collection");
          if (s.list.length) root(d).put("PageMode", "UseAttachments");
        },
        false,
      ),
  };
}
