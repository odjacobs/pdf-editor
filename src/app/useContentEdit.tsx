import { useState } from "react";
import type { ApplyInfo } from "./usePageTools";
import type { OpenDoc, useDocument } from "./useDocument";
import { LinkDialog } from "../components/edit/LinkDialog";
import type { OutlineEdit } from "../components/panels/OutlinePanel";
import type { useSearch } from "../components/search/useSearch";
import type { EngineClient } from "../engine/client";
import type { DocInfo, EditableLink, ImageCrop, LinkTarget, Matrix, PageObject, Rect, ReplaceResult } from "../engine/types";
import { chooseSaveTarget, pickAnyFile, writePdf } from "../platform/files";

interface Args {
  engine: EngineClient;
  doc: OpenDoc | null;
  run: ReturnType<typeof useDocument>["run"];
  applyInfo: ApplyInfo;
  /** The page being looked at, counted from 0. */
  current: number;
  /** Pages selected in the page panel, kept through an edit. */
  selection: ReadonlySet<number>;
  search: ReturnType<typeof useSearch>;
}

/** The link whose destination is being chosen: a new one over `bounds`, or one there already. */
type LinkAsked = { page: number; bounds: Rect; link?: undefined } | { page: number; link: EditableLink };

/** Share of the page a newly added picture may take up, each way. */
const NEW_PICTURE = 0.6;

/**
 * Changing what is on the pages themselves: their pictures and drawings,
 * their links, the document's bookmarks, and text found by a search. Holds
 * what is selected and carries out each change as one step that can be undone.
 */
export function useContentEdit({ engine, doc, run, applyInfo, current, selection, search }: Args) {
  const [object, setObject] = useState<{ page: number; id: number } | null>(null);
  const [link, setLink] = useState<{ page: number; id: number } | null>(null);
  const [asked, setAsked] = useState<LinkAsked | null>(null);
  const [working, setWorking] = useState(false);
  const [replacement, setReplacement] = useState("");
  const [replaced, setReplaced] = useState<ReplaceResult | null>(null);

  /** Make a change, taking on the document as the engine reports it afterwards. */
  const change = async (task: () => Promise<DocInfo>, showBusy = false) => {
    if (working) return false;
    setWorking(true);
    try {
      return await run(async () => applyInfo(await task(), { select: [...selection], keepAnnotation: true }), showBusy);
    } finally {
      setWorking(false);
    }
  };

  // ---- Pictures and drawings -------------------------------------------------

  /** A picture file chosen by the user, with its size in pixels. */
  const choosePicture = async () => {
    const file = await pickAnyFile("image/png,image/jpeg");
    if (!file) return null;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const bitmap = await createImageBitmap(file).catch(() => null);
    if (!bitmap) throw new Error(`${file.name} is not a PNG or JPEG picture that can be read.`);
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return { bytes, ...size };
  };

  const objectsOn = (page: number) => ({
    selected: object?.page === page ? object.id : null,
    onSelect: (id: number | null) => setObject(id === null ? null : { page, id }),
    onTransform: (target: PageObject, matrix: Matrix) => void change(() => engine.call("transformObject", page, target, matrix)),
    onDelete: (target: PageObject) => {
      setObject(null);
      void change(() => engine.call("deleteObject", page, target));
    },
    onCrop: (target: PageObject, crop: ImageCrop) => void change(() => engine.call("cropImage", page, target, crop)),
    onReplace: (target: PageObject) =>
      void run(async () => {
        const picture = await choosePicture();
        if (picture) await change(() => engine.call("replaceImage", page, target, picture.bytes));
      }),
    onSavePicture: (target: PageObject) =>
      void run(async () => {
        const bytes = await engine.call("objectPicture", page, target);
        const name = `Picture from page ${page + 1}.png`;
        const where = await chooseSaveTarget(name, true);
        if (where) await writePdf(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "image/png" }), name, where);
      }),
    onOrder: (target: PageObject, to: "front" | "back") => {
      // Its place in the drawing order, which is what names it, is about to change.
      setObject(null);
      void change(() => engine.call("orderObject", page, target, to));
    },
    busy: working,
  });

  /** Put a picture from a file in the middle of the current page. */
  const addPicture = () =>
    run(async () => {
      const size = doc?.pages[current];
      if (!size) return;
      const picture = await choosePicture();
      if (!picture) return;
      // At 96 pixels to the inch, made smaller if that would crowd the page.
      const natural = [picture.width * 0.75, picture.height * 0.75];
      const fit = Math.min(1, (size.width * NEW_PICTURE) / natural[0], (size.height * NEW_PICTURE) / natural[1]);
      const [w, h] = [natural[0] * fit, natural[1] * fit];
      const left = (size.width - w) / 2;
      const top = (size.height - h) / 2;
      await change(() => engine.call("addImage", current, picture.bytes, [left, top, left + w, top + h]));
    });

  // ---- Links -------------------------------------------------------------------

  const linksOn = (page: number) => ({
    selected: link?.page === page ? link.id : null,
    onSelect: (id: number | null) => setLink(id === null ? null : { page, id }),
    onCreate: (bounds: Rect) => setAsked({ page, bounds }),
    onChange: (target: EditableLink, bounds: Rect) => void change(() => engine.call("updateLink", page, target, { bounds })),
    onEdit: (target: EditableLink) => setAsked({ page, link: target }),
    onDelete: (target: EditableLink) => {
      setLink(null);
      void change(() => engine.call("deleteLink", page, target));
    },
    busy: working,
  });

  const applyLink = (target: LinkTarget) => {
    const to = asked;
    setAsked(null);
    if (!to) return;
    void change(() =>
      to.link ? engine.call("updateLink", to.page, to.link, { target }) : engine.call("addLink", to.page, to.bounds, target),
    );
  };

  // ---- Bookmarks ---------------------------------------------------------------

  /** The view a new bookmark leads to: the top of the page being looked at, at the reader's own zoom. */
  const here = (): LinkTarget => ({ page: current, at: [0, 0], uri: null });

  const bookmarks: OutlineEdit = {
    onAdd: (parent, index, title) => void change(() => engine.call("addBookmark", parent, index, { title, target: here() })),
    onRename: (path, title) => void change(() => engine.call("updateBookmark", path, { title })),
    onRetarget: (path) => void change(() => engine.call("updateBookmark", path, { target: here() })),
    onMove: (path, toParent, index) => void change(() => engine.call("moveBookmark", path, toParent, index)),
    onDelete: (path) => void change(() => engine.call("deleteBookmark", path)),
    busy: working,
  };

  // ---- Find and replace --------------------------------------------------------

  const replace = (pages: number[], only?: number) => {
    const { query, options } = search;
    setReplaced(null);
    return change(async () => {
      const { info, ...result } = await engine.call("replaceText", query, replacement, options, pages, only);
      setReplaced(result);
      return info;
    }, pages.length > 20);
  };

  const replaceFields = {
    replacement,
    onReplacement: setReplacement,
    canReplace: !!search.active && !working,
    total: search.query ? search.total : null,
    searching: search.running,
    onReplaceOne: () => {
      if (search.active) void replace([search.active.page], search.active.index);
    },
    onReplaceAll: () => void replace(search.pages.slice()),
    busy: working,
    result: replaced,
  };

  const element = asked && doc && (
    <LinkDialog
      open
      pageCount={doc.pages.length}
      initial={asked.link ? { page: asked.link.page, at: asked.link.at, uri: asked.link.uri } : null}
      currentPage={current}
      onApply={applyLink}
      onRemove={
        asked.link
          ? () => {
              const { page, link: target } = asked;
              setAsked(null);
              setLink(null);
              void change(() => engine.call("deleteLink", page, target));
            }
          : undefined
      }
      onClose={() => setAsked(null)}
    />
  );

  return { objectsOn, linksOn, addPicture, bookmarks, replaceFields, working, element, clear: () => (setObject(null), setLink(null)) };
}
