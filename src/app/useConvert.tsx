import { useRef, useState } from "react";
import type { ApplyInfo } from "./usePageTools";
import type { OpenDoc, useDocument } from "./useDocument";
import { ExportDialog, FromPicturesDialog, OcrDialog, OptimizeDialog, StandardDialog, type ExportChoice } from "../components/convert";
import { plural } from "../components/convert/convert";
import type { Dialogs } from "../components/Dialog";
import type { EngineClient } from "../engine/client";
import type { FromImages, OcrLanguage, OcrPage, OptimizeOptions, OptimizeResult, SpaceUsed, Standard, StandardOptions, StandardProblem, StandardReport } from "../engine/types";
import { LANGUAGES, openReader } from "../ocr/reader";
import { chooseFolder, chooseSaveTarget, folderName, pickFiles, writeInFolder, writePdf, type OpenedFile } from "../platform/files";

/** The things the File menu's converting entries can open. */
export type ConvertKind = "export" | "fromPictures" | "ocr" | "optimize" | "standard";

interface Args {
  engine: EngineClient;
  dialogs: Dialogs;
  doc: OpenDoc | null;
  run: ReturnType<typeof useDocument>["run"];
  applyInfo: ApplyInfo;
  /** The page being looked at, counted from 0. */
  current: number;
  /** Pages selected in the page panel, kept through an edit. */
  selection: ReadonlySet<number>;
  /** Show a new document: here when nothing is open, otherwise beside this one. */
  openFile: (file: OpenedFile) => void;
}

type Shown =
  | { kind: "export" }
  | { kind: "fromPictures" }
  | { kind: "ocr"; progress?: { done: number; total: number }; result?: { pages: number; words: number; stopped: boolean } }
  | { kind: "optimize"; space: SpaceUsed | null; working: boolean; result?: OptimizeResult }
  | { kind: "standard"; report: StandardReport | null; working: boolean; refused?: StandardProblem[] };

const baseName = (name: string) => name.replace(/\.pdf$/i, "");
const EXTENSION = { word: "docx", excel: "xlsx", powerpoint: "pptx", text: "txt" } as const;
/** The resolution pages are drawn at for reading: what Tesseract was trained on. */
const READING_DPI = 300;

/**
 * Converting: exporting pages as Office files, pictures or text; making a PDF
 * of pictures; reading the text of scanned pages; making the file smaller;
 * and the archival and printing standards. Holds the dialog on show.
 */
export function useConvert({ engine, dialogs, doc, run, applyInfo, current, selection, openFile }: Args) {
  const [shown, setShown] = useState<Shown | null>(null);
  const stop = useRef(false);
  const pageCount = doc?.pages.length ?? 0;
  const close = () => setShown(null);
  const told = (title: string, message: string) => dialogs.choose({ title, message, buttons: [{ id: "ok", label: "OK", kind: "primary" }] });

  const open = (kind: ConvertKind) => {
    if (kind === "fromPictures") return setShown({ kind });
    if (!doc) return;
    if (kind === "optimize") {
      setShown({ kind, space: null, working: false });
      void run(async () => {
        const space = await engine.call("spaceUsed");
        setShown((s) => (s?.kind === "optimize" ? { ...s, space } : s));
      });
    } else if (kind === "standard") {
      setShown({ kind, report: null, working: false });
      void check("PDF/A-2b");
    } else setShown({ kind });
  };

  // ---- Exporting -------------------------------------------------------------------

  const exportPages = (pages: number[], choice: ExportChoice) =>
    run(async () => {
      if (!doc) return;
      const base = baseName(doc.name);
      if (choice.format === "pictures") {
        const extension = choice.options.format === "jpeg" ? "jpg" : "png";
        if (pages.length === 1) {
          // Where to save is asked first: a browser lets a page ask only straight after a click.
          const name = `${base} page ${pages[0] + 1}.${extension}`;
          const target = await chooseSaveTarget(name, true);
          if (!target) return;
          close();
          await writePdf(new Blob([(await engine.call("exportImage", pages[0], choice.options)) as Uint8Array<ArrayBuffer>]), name, target);
          return;
        }
        const folder = await chooseFolder();
        if (!folder) return;
        close();
        const digits = String(pageCount).length;
        for (const page of pages) await writeInFolder(folder, `${base} page ${String(page + 1).padStart(digits, "0")}.${extension}`, await engine.call("exportImage", page, choice.options));
        await told("Images exported", `The program saved ${plural(pages.length, "image")} in ${folderName(folder)}.`);
        return;
      }
      const name = `${base}.${EXTENSION[choice.format]}`;
      const target = await chooseSaveTarget(name, true);
      if (!target) return;
      close();
      const made =
        choice.format === "word"
          ? await engine.call("exportWord", pages, choice.options)
          : choice.format === "excel"
            ? await engine.call("exportExcel", pages, choice.options)
            : choice.format === "powerpoint"
              ? await engine.call("exportPowerPoint", pages, choice.options)
              : await engine.call("exportText", pages, choice.options);
      await writePdf(new Blob([made as BlobPart]), name, target);
    }, true);

  // ---- A PDF of pictures -------------------------------------------------------------

  const fromPictures = (files: File[], options: FromImages) =>
    run(async () => {
      const sources = await Promise.all(files.map(async (file) => ({ bytes: new Uint8Array(await file.arrayBuffer()) })));
      const bytes = await engine.call("pdfFromImages", sources, options);
      close();
      const name = `${files[0].name.replace(/\.[^.]+$/, "")}.pdf`;
      openFile({ name, data: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" }) });
    }, true);

  // ---- Reading scanned pages ---------------------------------------------------------

  const read = (pages: number[], language: OcrLanguage) =>
    run(async () => {
      stop.current = false;
      setShown({ kind: "ocr", progress: { done: 0, total: pages.length } });
      const reader = await openReader([language]);
      const done: OcrPage[] = [];
      try {
        for (const page of pages) {
          if (stop.current) break;
          done.push(await reader.read(await engine.call("ocrInput", page, READING_DPI)));
          setShown((s) => (s?.kind === "ocr" ? { ...s, progress: { done: done.length, total: pages.length } } : s));
        }
      } catch (err) {
        // The dialog must not be left saying it is still reading.
        setShown(null);
        throw err;
      } finally {
        await reader.close();
      }
      const words = done.reduce((sum, page) => sum + page.lines.reduce((n, line) => n + line.words.length, 0), 0);
      if (words) applyInfo(await engine.call("applyOcr", done), { select: [...selection], keepAnnotation: true });
      setShown({ kind: "ocr", result: { pages: done.length, words, stopped: stop.current } });
    });

  // ---- Making the file smaller ---------------------------------------------------------

  const optimize = (options: OptimizeOptions) =>
    run(async () => {
      setShown((s) => (s?.kind === "optimize" ? { ...s, working: true } : s));
      try {
        const result = await engine.call("optimize", options);
        setShown((s) => (s?.kind === "optimize" ? { ...s, working: false, result } : s));
      } catch (err) {
        setShown((s) => (s?.kind === "optimize" ? { ...s, working: false } : s));
        throw err;
      }
    });

  const saveSmaller = () =>
    run(async () => {
      if (!doc || shown?.kind !== "optimize" || !shown.result) return;
      const name = `${baseName(doc.name)} (smaller).pdf`;
      const target = await chooseSaveTarget(name);
      if (!target) return;
      await writePdf(shown.result.bytes, name, target);
      close();
    });

  // ---- Standards -------------------------------------------------------------------------

  const check = (standard: Standard) =>
    run(async () => {
      setShown((s) => (s?.kind === "standard" ? { kind: "standard", report: null, working: false } : s));
      const report = await engine.call("checkStandard", standard);
      setShown((s) => (s?.kind === "standard" ? { ...s, report } : s));
    });

  const convert = (options: StandardOptions) =>
    run(async () => {
      if (!doc) return;
      const name = `${baseName(doc.name)} (${options.standard.replace("/", "-")}).pdf`;
      const target = await chooseSaveTarget(name);
      if (!target) return;
      setShown((s) => (s?.kind === "standard" ? { ...s, working: true, refused: undefined } : s));
      try {
        const result = await engine.call("convertToStandard", options);
        if (!result.bytes) {
          setShown((s) => (s?.kind === "standard" ? { ...s, working: false, refused: result.remaining } : s));
          return;
        }
        await writePdf(result.bytes, name, target);
        close();
        await told(`Saved as ${options.standard}`, `The program saved ${name}. The open document did not change.`);
      } catch (err) {
        setShown((s) => (s?.kind === "standard" ? { ...s, working: false } : s));
        throw err;
      }
    });

  const element =
    shown?.kind === "export" ? (
      <ExportDialog open pageCount={pageCount} current={current} onExport={(pages, choice) => void exportPages(pages, choice)} onClose={close} />
    ) : shown?.kind === "fromPictures" ? (
      <FromPicturesDialog open pick={() => pickFiles("image/png,image/jpeg,image/tiff,image/gif,image/bmp,.png,.jpg,.jpeg,.tif,.tiff,.gif,.bmp")} onCreate={(files, options) => void fromPictures(files, options)} onClose={close} />
    ) : shown?.kind === "ocr" ? (
      <OcrDialog
        open
        pageCount={pageCount}
        current={current}
        languages={LANGUAGES}
        plan={(pages) => engine.call("ocrPlan", pages)}
        onRead={(pages, language) => void read(pages, language)}
        progress={shown.progress}
        onStop={() => (stop.current = true)}
        result={shown.result}
        onClose={close}
      />
    ) : shown?.kind === "optimize" ? (
      <OptimizeDialog open space={shown.space} onOptimize={(options) => void optimize(options)} working={shown.working} result={shown.result} onSave={() => void saveSmaller()} onClose={close} />
    ) : shown?.kind === "standard" ? (
      <StandardDialog open report={shown.report} onCheck={(standard) => void check(standard)} onConvert={(options) => void convert(options)} working={shown.working} refused={shown.refused} onClose={close} />
    ) : null;

  return { open, element };
}
