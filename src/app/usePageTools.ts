import { withPassword, type OpenDoc, type useDocument } from "./useDocument";
import type { Dialogs } from "../components/Dialog";
import type { EngineClient } from "../engine/client";
import type { DocInfo } from "../engine/types";
import { chooseSaveTarget, pickPdf, readAll, writePdf, type OpenedFile } from "../platform/files";

/** The `count` page numbers starting at `from`. */
export const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

/** Take on the document state the engine reports after an edit. */
export type ApplyInfo = (
  info: DocInfo,
  options?: { select?: number[]; scrollTo?: number; keepAnnotation?: boolean },
) => void;

interface Args {
  engine: EngineClient;
  dialogs: Dialogs;
  doc: OpenDoc | null;
  run: ReturnType<typeof useDocument>["run"];
  applyInfo: ApplyInfo;
  /** Pages explicitly selected in the thumbnail panel. */
  selection: ReadonlySet<number>;
  /** Pages the toolbar's page tools act on. */
  targets: number[];
}

/** Changes to the list of pages (rotate, delete, move, insert, extract), and undo and redo. */
export function usePageTools({ engine, dialogs, doc, run, applyInfo, selection, targets }: Args) {
  const pageCount = doc?.pages.length ?? 0;

  const undo = () => run(async () => applyInfo(await engine.call("undo")));
  const redo = () => run(async () => applyInfo(await engine.call("redo")));

  const rotate = (degrees: number) =>
    run(async () =>
      applyInfo(await engine.call("rotatePages", targets, degrees), { select: [...selection] }),
    );

  const remove = () => run(async () => applyInfo(await engine.call("deletePages", targets)));

  /** Move pages to the gap before page `slot` (in the current numbering). */
  const move = (pages: number[], slot: number) =>
    run(async () => {
      const contiguous = pages[pages.length - 1] - pages[0] === pages.length - 1;
      if (contiguous && slot >= pages[0] && slot <= pages[pages.length - 1] + 1) return;
      const info = await engine.call("movePages", pages, slot);
      const landed = slot - pages.filter((p) => p < slot).length;
      applyInfo(info, { select: pages.length > 1 ? range(landed, pages.length) : [] });
    });

  const insertFile = (file: OpenedFile, at: number) =>
    run(async () => {
      const bytes = await readAll(file.data);
      const info = await withPassword(dialogs, file.name, (password) =>
        engine.call("insertPdf", bytes, at, password),
      );
      if (!info) return;
      const added = info.pages.length - pageCount;
      applyInfo(info, { select: added > 1 ? range(at, added) : [], scrollTo: at });
    }, true);

  /** Insert another PDF's pages at gap `at`, once the user has picked the file. */
  const insertAt = (at: number) =>
    run(async () => {
      const file = await pickPdf();
      if (file) await insertFile(file, at);
    });

  const extract = (pages: number[]) =>
    run(async () => {
      if (!doc) return;
      const base = doc.name.replace(/\.pdf$/i, "");
      const suffix = pages.length === 1 ? `page-${pages[0] + 1}` : "extract";
      const target = await chooseSaveTarget(`${base}-${suffix}.pdf`);
      if (!target) return;
      const bytes = await engine.call("extractPages", pages);
      await writePdf(bytes, target === "download" ? `${base}-${suffix}.pdf` : target.name, target);
    }, true);

  return { undo, redo, rotate, remove, move, insertFile, insertAt, extract };
}
