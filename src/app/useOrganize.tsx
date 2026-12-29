import { useRef, useState, type ReactNode } from "react";
import { reason } from "./reason";
import { measureTilts } from "./measureTilts";
import { readPageNumbers } from "./readPageNumbers";
import type { ApplyInfo } from "./usePageTools";
import { withPassword, type OpenDoc, type useDocument } from "./useDocument";
import type { Dialogs } from "../components/Dialog";
import {
  BackgroundDialog,
  BlankPageDialog,
  CollateDialog,
  CropDialog,
  HeaderFooterDialog,
  inRange,
  MergeDialog,
  PageLabelsDialog,
  ResizeDialog,
  SplitDialog,
  StraightenDialog,
  WatermarkDialog,
  type CollateResult,
  type StraightenResult,
} from "../components/organize";
import type { EngineClient } from "../engine/client";
import type { DocInfo, LabelRange, OutlineNode, PageBoxes, PageRange, SplitBy, SplitPart, Stamped } from "../engine/types";
import { chooseFolder, folderName, pickAnyFile, pickPdf, readAll, writeInFolder, type OpenedFile } from "../platform/files";

/** The things the Pages menu can open. */
export type OrganizeKind = "merge" | "split" | "replace" | "blank" | "crop" | "resize" | "labels" | "headerFooter" | "watermark" | "background" | "collate" | "straighten";

/** A file in the list to combine: another PDF, or the document that is open. */
interface MergeEntry {
  file: OpenedFile | "open";
  name: string;
  pages: number | null;
  size: number;
}

/** The dialog on show, with what it needed read from the document first. */
type Shown =
  | { kind: "merge" | "blank" | "resize" | "collate" | "straighten" }
  | { kind: "split"; levels: number }
  | { kind: "crop"; boxes: PageBoxes }
  | { kind: "labels"; ranges: LabelRange[] }
  | { kind: "headerFooter" | "watermark" | "background"; stamped: Stamped };

interface Args {
  engine: EngineClient;
  dialogs: Dialogs;
  doc: OpenDoc | null;
  run: ReturnType<typeof useDocument>["run"];
  setError: (error: string) => void;
  setNotice: (notice: string) => void;
  applyInfo: ApplyInfo;
  current: number;
  /** Pages the page tools act on: those selected, or the current one. */
  targets: number[];
}

const pagesOf = (ranges: PageRange[]) => ranges.flatMap((r) => Array.from({ length: r.to - r.from + 1 }, (_, i) => r.from + i).filter((p) => inRange(r, p)));
const depth = (nodes: OutlineNode[]): number => nodes.reduce((deepest, node) => Math.max(deepest, 1 + depth(node.children)), 0);
const baseName = (name: string) => name.replace(/\.pdf$/i, "");
const plural = (n: number, one: string, many = one + "s") => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/**
 * Organizing pages: combining and splitting files, replacing, adding blank
 * pages, cropping, resizing and numbering them, and what goes on every page
 * (header and footer, watermark, background). Holds the dialog on show and
 * carries out what it comes back with.
 */
export function useOrganize({ engine, dialogs, doc, run, setError, setNotice, applyInfo, current, targets }: Args) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [merging, setMerging] = useState<MergeEntry[]>([]);
  const [plan, setPlan] = useState<SplitPart[] | null>(null);
  /** The latest split asked about: an answer to an older one is dropped. */
  const asked = useRef(0);

  /** Close the dialog and make the change it asked for, as one step that can be undone. */
  const apply = (change: () => Promise<DocInfo>, options: Parameters<ApplyInfo>[1] = { keepAnnotation: true }) => {
    setShown(null);
    return run(async () => applyInfo(await change(), options), true);
  };

  const open = (kind: OrganizeKind) =>
    run(async () => {
      if (!doc) return;
      if (kind === "replace") return replace();
      if (kind === "merge") setMerging([{ file: "open", name: doc.name, pages: doc.pages.length, size: doc.data.size }]);
      if (kind === "split") {
        setPlan(null);
        setShown({ kind, levels: depth(await engine.call("outline")) });
      } else if (kind === "crop") setShown({ kind, boxes: await engine.call("pageBoxes", current) });
      else if (kind === "labels") setShown({ kind, ranges: await engine.call("labelRanges") });
      else if (kind === "headerFooter" || kind === "watermark" || kind === "background") setShown({ kind, stamped: await engine.call("stamped") });
      else setShown({ kind });
    });

  // ---- Replacing pages ------------------------------------------------------

  /** Put pages of another PDF in place of the pages acted on, which must be next to each other. */
  const replace = async () => {
    if (!doc) return;
    const [first, count] = [targets[0], targets.length];
    if (targets.some((page, i) => page !== first + i)) return setError("To replace pages, select adjacent pages.");
    const file = await pickPdf();
    if (!file) return;
    const pages = count === 1 ? `page ${first + 1}` : `pages ${first + 1} to ${first + count}`;
    const choice = await dialogs.choose({
      title: "Replace pages",
      message: `Replace ${pages} with the first ${plural(count, "page")} of ${file.name}? The bookmarks, links and comments on ${count === 1 ? "that page" : "those pages"} do not change.`,
      buttons: [
        { id: "replace", label: "Replace", kind: "primary" },
        { id: "cancel", label: "Cancel" },
      ],
    });
    if (choice !== "replace") return;
    const bytes = await readAll(file.data);
    const info = await withPassword(dialogs, file.name, (password) => engine.call("replacePages", first, count, bytes, 0, password));
    if (info) applyInfo(info, { select: count > 1 ? targets : [], scrollTo: first });
  };

  // ---- Combining files ------------------------------------------------------

  const addToMerge = () =>
    run(async () => {
      const file = await pickPdf();
      if (file) setMerging((list) => [...list, { file, name: file.name, pages: null, size: file.data.size }]);
    });

  /** Add the other files around the open document, in the order of the list. */
  const merge = (bookmarks: boolean) => {
    setShown(null);
    return run(async () => {
      if (!doc) return;
      let info: DocInfo | undefined;
      // Where the next file goes: before the open document's pages until the list reaches it, then after them.
      let at = 0;
      for (const entry of merging) {
        if (entry.file === "open") {
          at += doc.pages.length;
          continue;
        }
        const { file } = entry;
        const bytes = await readAll(file.data);
        const place = at;
        const added = await withPassword(dialogs, file.name, (password) =>
          engine.call("insertPdf", bytes, place, password, bookmarks ? { name: baseName(file.name) } : undefined),
        );
        // A file whose password was not given is left out; the rest still go in.
        if (!added) continue;
        at += added.pages.length - (info ?? doc).pages.length;
        info = added;
      }
      if (info) applyInfo(info, { scrollTo: 0 });
    }, true);
  };

  // ---- Splitting ------------------------------------------------------------

  const planSplit = (by: SplitBy) => {
    const mine = ++asked.current;
    setPlan(null);
    engine.call("splitPlan", by).then(
      (parts) => mine === asked.current && setPlan(parts),
      (err) => mine === asked.current && setError(reason(err)),
    );
  };

  const split = (by: SplitBy) => {
    setShown(null);
    return run(async () => {
      const folder = await chooseFolder();
      if (!folder) return;
      const parts = await engine.call("splitPlan", by);
      for (const part of parts) await writeInFolder(folder, `${part.name}.pdf`, await engine.call("extractPart", part));
      await dialogs.choose({
        title: "Split complete",
        message: `The program saved ${plural(parts.length, "file")} in ${folderName(folder)}. The open document did not change.`,
        buttons: [{ id: "ok", label: "OK", kind: "primary" }],
      });
    }, true);
  };

  // ---- Putting pages in order -----------------------------------------------

  const collate = ({ order, pages, answered, unnumbered }: CollateResult) => {
    setShown(null);
    return run(async () => {
      applyInfo(await engine.call("orderPages", order), { scrollTo: 0 });
      const said = [`The program sorted ${plural(pages, "page")}.`];
      if (answered) said.push(`You gave the number for ${plural(answered, "page")}.`);
      if (unnumbered) said.push(`${plural(unnumbered, "page")} ${unnumbered === 1 ? "has" : "have"} no number.`);
      setNotice(said.join(" "));
    }, true);
  };

  // ---- Straightening pages ---------------------------------------------------

  const straighten = ({ tilts, straight, unclear }: StraightenResult) => {
    setShown(null);
    return run(async () => {
      applyInfo(await engine.call("straightenPages", tilts), { keepAnnotation: true });
      const said = [`The program straightened ${plural(tilts.length, "page")}.`];
      if (straight) said.push(`${plural(straight, "page")} ${straight === 1 ? "was" : "were"} already straight.`);
      if (unclear) said.push(`${plural(unclear, "page")} ${unclear === 1 ? "has" : "have"} no clear angle.`);
      if (straight || unclear) said.push(`The program did not change ${straight + unclear === 1 ? "this page" : "these pages"}.`);
      setNotice(said.join(" "));
    }, true);
  };

  // ---- The dialog on show ---------------------------------------------------

  const pickImage = async () => {
    const file = await pickAnyFile("image/png,image/jpeg");
    return file && { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) };
  };
  const close = () => setShown(null);

  let element: ReactNode = null;
  if (doc && shown) {
    const common = { pages: doc.pages, current };
    switch (shown.kind) {
      case "merge":
        element = (
          <MergeDialog
            files={merging}
            onAdd={() => void addToMerge()}
            onRemove={(index) =>
              merging[index].file === "open"
                ? setError("You cannot remove the open document from the list. The program adds the other files to it.")
                : setMerging((list) => list.filter((_, i) => i !== index))
            }
            onMove={(from, to) =>
              setMerging((list) => {
                const next = [...list];
                next.splice(to, 0, ...next.splice(from, 1));
                return next;
              })
            }
            onDone={(result) => (result ? void merge(result.bookmarks) : close())}
          />
        );
        break;
      case "split":
        element = (
          <SplitDialog
            pageCount={doc.pages.length}
            fileName={doc.name}
            maxBookmarkLevel={shown.levels}
            plan={plan}
            onChange={planSplit}
            onDone={(by) => (by ? void split(by) : close())}
          />
        );
        break;
      case "blank":
        element = (
          <BlankPageDialog
            {...common}
            onDone={(r) => (r ? void apply(() => engine.call("insertBlankPages", r.at, r.count, r.size), { scrollTo: r.at }) : close())}
          />
        );
        break;
      case "collate":
        element = (
          <CollateDialog
            {...common}
            engine={engine}
            read={(pages, area, mirror, progress, signal) => readPageNumbers(engine, pages, area, mirror, progress, signal)}
            onDone={(r) => (r ? void collate(r) : close())}
          />
        );
        break;
      case "straighten":
        element = (
          <StraightenDialog
            {...common}
            engine={engine}
            measure={(pages, progress, signal) => measureTilts(engine, pages, progress, signal)}
            onDone={(r) => (r ? void straighten(r) : close())}
          />
        );
        break;
      case "crop":
        element = (
          <CropDialog
            {...common}
            engine={engine}
            boxes={shown.boxes}
            onDone={(r) =>
              r
                ? void apply(() => engine.call("cropPages", pagesOf(r.ranges), "margins" in r ? r.margins : { left: 0, top: 0, right: 0, bottom: 0 }))
                : close()
            }
          />
        );
        break;
      case "resize":
        element = (
          <ResizeDialog
            {...common}
            onDone={(r) =>
              r ? void apply(() => engine.call("resizePages", pagesOf(r.ranges), r.size, { scaleContent: r.scaleContent, anchor: "center" })) : close()
            }
          />
        );
        break;
      case "labels":
        element = (
          <PageLabelsDialog
            ranges={shown.ranges}
            pageCount={doc.pages.length}
            current={current}
            onDone={(ranges) => (ranges ? void apply(() => engine.call("setLabelRanges", ranges)) : close())}
          />
        );
        break;
      case "headerFooter":
        element = (
          <HeaderFooterDialog
            {...common}
            engine={engine}
            initial={shown.stamped.headerFooter}
            fileName={doc.name}
            onDone={(r) => (r ? void apply(() => engine.call("setHeaderFooter", r === "remove" ? null : r)) : close())}
          />
        );
        break;
      case "watermark":
        element = (
          <WatermarkDialog
            {...common}
            engine={engine}
            initial={shown.stamped.watermark}
            onPickImage={pickImage}
            onDone={(r) => (r ? void apply(() => engine.call("setWatermark", r === "remove" ? null : r)) : close())}
          />
        );
        break;
      case "background":
        element = (
          <BackgroundDialog
            {...common}
            engine={engine}
            initial={shown.stamped.background}
            onPickImage={pickImage}
            onDone={(r) => (r ? void apply(() => engine.call("setBackground", r === "remove" ? null : r)) : close())}
          />
        );
        break;
    }
  }

  return { open, element };
}
